// A public node puts reads off whenever it likes (HTTP 429). For every action of the site: a click at such a moment is not
// lost and does not fail, the page says what it waits for, and the action goes on by itself once the node answers. And until
// the page knows the contracts, every button waits with the reason beside it. Stub stack only; before without-staking.spec.ts,
// which takes the staking contract away.
import { housePoolAbi, lMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { expect, type Locator, type Page, test } from "@playwright/test";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  type Hex,
  http,
  keccak256,
  toBytes,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { base, SIZE } from "./template.ts";
import { installWallet } from "./wallet-shim.ts";

const RPC = "http://127.0.0.1:18701";
const API = "http://127.0.0.1:18702";
const GATEWAY = "http://127.0.0.1:18707/rpc";
const CORS = { "access-control-allow-origin": "*" };
const DATE = "2026-11-25";
const NOT_CONNECTED = "Connect a wallet on the right network first.";
// The page's words (live/desk.ts).
const BUSY = "The network does not answer yet. This page asks again by itself.";
const UNREAD = "Contract addresses could not be read from the network.";
// anvil's public test mnemonic: account 1 trades and holds the test coins, account 2 is the guardian.
const at = (addressIndex: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex,
  });
const [TRADER, GUARDIAN] = [at(1).address, at(2)];
const REAL = process.env.CLOSARI_E2E_STACK === "real";

const transport = http(RPC);
const reader = createPublicClient({ chain: foundry, transport, cacheTime: 0 });
const devnet = createTestClient({ mode: "anvil", chain: foundry, transport });
const mined = async (hash: Hex) =>
  expect((await reader.waitForTransactionReceipt({ hash })).status).toBe("success");

const panel = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
const ticketOf = (page: Page) => page.getByRole("complementary", { name: "Order ticket" });
const reviewOf = (page: Page) => page.getByRole("dialog", { name: /^(Buy|Sell) [\d.,]+ shares$/ });
async function confirmed(page: Page, label: string, inBlock = true): Promise<void> {
  const row = panel(page, "Transactions").getByRole("listitem").filter({ hasText: label }).last();
  await expect(row).toContainText(inBlock ? /Confirmed in block \d+/ : /Confirmed$/, {
    timeout: 40_000,
  });
}
async function control(body: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${API}/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.ok).toBe(true);
}

test.skip(REAL, "the real stack has ended its day; nothing here depends on the indexer");

let c: { market: Address; factory: Address; pool: Address };
test.beforeAll(async () => {
  if (REAL) return;
  // The market that the terminal opens for SPY, which no other spec trades.
  const res = await fetch(`${API}/v1/markets?ticker=SPY&kind=ABOVE&date=${DATE}`);
  const list = ((await res.json()) as { data: { address: Address; edges8: string[] }[] }).data;
  list.sort((a, b) => Number(BigInt(a.edges8[0] ?? 0) - BigInt(b.edges8[0] ?? 0)));
  const market = list[list.length === 1 ? 0 : 3]?.address as Address;
  const factory = await reader.readContract({
    address: market,
    abi: lMSRMarketAbi,
    functionName: "factory",
  });
  const pool = await reader.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "pool",
  });
  c = { market, factory, pool };
  // Room for a deposit: only the timelock sets the cap.
  const house = { address: pool, abi: housePoolAbi } as const;
  const [timelock, value] = await Promise.all([
    reader.readContract({ ...house, functionName: "timelock" }),
    reader.readContract({ ...house, functionName: "navDeposit" }),
  ]);
  await devnet.impersonateAccount({ address: timelock });
  await devnet.setBalance({ address: timelock, value: 10n ** 18n });
  const owner = createWalletClient({ account: timelock, chain: foundry, transport });
  await mined(
    await owner.writeContract({
      ...house,
      functionName: "setDepositCap",
      args: [value + 1_000_000_000n],
    }),
  );
  await devnet.stopImpersonatingAccount({ address: timelock });
});

/** The node between the page and the chain. While `isOff` it puts every request off. */
let node: { isOff: boolean };
let errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await control({ geoBlocked: false, relayEnabled: true, relayRefuse: null });
  errors = [];
  page.on("console", (m) => {
    const isPutOff = /status of 429/.test(m.text()) && m.location().url === GATEWAY;
    if (m.type() === "error" && !isPutOff) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await installWallet(page, { rpc: RPC, account: TRADER, startChainId: 1 });
  const mine = { isOff: false };
  node = mine;
  await page.route(GATEWAY, async (route) => {
    if (mine.isOff) await route.fulfill({ status: 429, headers: CORS, body: "" });
    else await route.continue();
  });
});
test.afterEach(async ({ page }) => {
  expect(errors).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

async function connect(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Connect wallet" });
  await dialog.getByRole("button", { name: "Test wallet" }).click();
  await page.getByRole("button", { name: "Switch to Closari test network" }).first().click();
  await expect(page.getByRole("button", { name: "Switch to Closari test network" })).toHaveCount(0);
}

/** Clicks while the node puts everything off, for longer than the reader's own few tries, and lets it answer then. */
async function clickWhileOff(page: Page, button: Locator, place: Locator): Promise<void> {
  await expect(button).toBeEnabled({ timeout: 45_000 });
  node.isOff = true;
  await button.click();
  await expect(place).toContainText(BUSY, { timeout: 20_000 });
  await page.waitForTimeout(2_000);
  await expect(place).toContainText(BUSY);
  await expect(place).not.toContainText(NOT_CONNECTED);
  node.isOff = false;
}

/** Opens the page while the node puts everything off: the button waits and the page says why. Then the node answers. */
async function openWhileOff(page: Page, path: string, button: Locator, place: Locator) {
  node.isOff = true;
  await page.goto(path);
  // Discovery has failed by now. It is asked again without a reload.
  await expect(place).toContainText(UNREAD, { timeout: 30_000 });
  await expect(place).not.toContainText(NOT_CONNECTED);
  if ((await button.count()) > 0) await expect(button).toBeDisabled();
  node.isOff = false;
  await expect(place).not.toContainText(UNREAD, { timeout: 45_000 });
}

async function order(page: Page, side: "Buy" | "Sell", size: string): Promise<void> {
  const ticket = ticketOf(page);
  await ticket.getByRole("button", { name: side, exact: true }).click();
  await ticket.getByRole("button", { name: /^Yes/ }).click();
  await ticket.getByLabel(`Shares to ${side.toLowerCase()}`).fill(size);
  const button = ticket.getByRole("button", { name: `Review ${side.toLowerCase()}` });
  await expect(button).toBeEnabled({ timeout: 45_000 });
  await button.click();
}

test("the pool: a deposit with its approval, a queued and an instant withdrawal", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.goto("/pool");
  await connect(page);

  await test.step("the page opens while the node is off", async () => {
    node.isOff = true;
    await page.reload();
    const form = panel(page, "Deposit");
    await expect(form.getByRole("status")).toContainText("The pool could not be read", {
      timeout: 30_000,
    });
    await expect(form.getByRole("button")).toHaveCount(0);
    node.isOff = false;
    await expect(form.getByLabel("USDC to deposit")).toBeVisible({ timeout: 45_000 });
  });

  await test.step("a deposit", async () => {
    const form = panel(page, "Deposit");
    await form.getByLabel("USDC to deposit").fill("40");
    await form.getByRole("checkbox").first().check();
    // The trades of the specs before can have stretched the price: up to 3% is agreed to.
    const again = form.getByRole("checkbox", { name: /Deposit all the same/ });
    if (await again.isVisible()) await again.check();
    await clickWhileOff(page, form.getByRole("button", { name: "Deposit", exact: true }), form);
    await confirmed(page, "Deposit");
    await expect(form).toContainText("Deposited 40.00 USDC.");
  });

  await test.step("a queued withdrawal", async () => {
    const form = panel(page, "Queued withdrawal");
    await form.getByLabel("Pool shares to queue").fill("15", { timeout: 30_000 });
    await clickWhileOff(page, form.getByRole("button", { name: "Request withdrawal" }), form);
    await confirmed(page, "Request withdrawal");
  });

  const now = panel(page, "Withdraw now");
  const button = now.getByRole("button", { name: "Withdraw now" });
  await test.step("an instant withdrawal", async () => {
    await now.getByLabel("Pool shares to withdraw now").fill("10");
    await clickWhileOff(page, button, now);
    await confirmed(page, "Withdraw now");
  });

  await test.step("the exits wait for the contracts", async () => {
    await openWhileOff(page, "/pool", button, now);
    await now.getByLabel("Pool shares to withdraw now").fill("1");
    await expect(button).toBeEnabled({ timeout: 45_000 });
  });
});

test("orders: through the relay, from the wallet with its approval, and a sale", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.goto("/terminal/spy");
  await connect(page);
  const ticket = ticketOf(page);
  const review = reviewOf(page);

  await test.step("the ticket waits for the contracts", async () => {
    const button = ticket.getByRole("button", { name: "Review buy" });
    await openWhileOff(page, "/terminal/spy", button, ticket);
  });

  await test.step("through the relay", async () => {
    await order(page, "Buy", SIZE.buy);
    await clickWhileOff(page, review.getByRole("button", { name: "Confirm buy" }), review);
    await confirmed(page, "Sign the order", false);
    await expect(ticket).toContainText(`Bought ${SIZE.buy} Yes shares.`, { timeout: 40_000 });
  });

  await test.step("from the wallet", async () => {
    await control({ relayEnabled: false });
    await page.reload();
    await order(page, "Buy", SIZE.buy);
    await clickWhileOff(page, review.getByRole("button", { name: "Confirm buy" }), review);
    await confirmed(page, "Approve USDC");
    await confirmed(page, "Buy shares");
    await expect(ticket).toContainText(`Bought ${SIZE.buy} Yes shares.`, { timeout: 40_000 });
  });

  await test.step("a sale", async () => {
    await order(page, "Sell", SIZE.part);
    await clickWhileOff(page, review.getByRole("button", { name: "Confirm sell" }), review);
    await confirmed(page, "Sell shares");
  });

  expect(
    await reader.readContract({
      address: c.market,
      abi: lMSRMarketAbi,
      functionName: "shares",
      args: [TRADER, 1],
    }),
  ).toBe(2n * base(SIZE.buy) - base(SIZE.part));
});

test("a claim", async ({ page }) => {
  const guardian = createWalletClient({ account: GUARDIAN, chain: foundry, transport });
  await mined(
    await guardian.writeContract({
      address: c.factory,
      abi: marketFactoryAbi,
      functionName: "guardianVoid",
      args: [c.market, keccak256(toBytes("waits"))],
    }),
  );
  await page.goto("/portfolio");
  await connect(page);
  const claims = panel(page, "Claims");
  const button = claims.getByRole("button", { name: `Claim SPY ${DATE}` });
  await openWhileOff(page, "/portfolio", button, claims);
  await clickWhileOff(page, button, claims);
  await confirmed(page, "Claim payout");
  await expect(button).toHaveCount(0, { timeout: 40_000 });
});

test("staking: stake with its approval, unstake, and the link of an API key", async ({ page }) => {
  test.setTimeout(180_000);
  await page.goto("/staking");
  await connect(page);
  const stake = panel(page, "Stake");
  const stakeButton = stake.getByRole("button", { name: "Stake", exact: true });
  await openWhileOff(page, "/staking", stakeButton, stake);
  await stake.getByLabel("CLSR to stake").fill("1000");
  await clickWhileOff(page, stakeButton, stake);
  await confirmed(page, "Approve CLSR");
  await confirmed(page, "Stake");

  const unstake = panel(page, "Unstake");
  await unstake.getByLabel("CLSR to unstake").fill("300");
  await clickWhileOff(page, unstake.getByRole("button", { name: "Unstake", exact: true }), unstake);
  await confirmed(page, "Unstake");

  const keys = panel(page, "API access");
  await keys.getByRole("button", { name: "Create a key" }).click();
  await clickWhileOff(
    page,
    keys.getByRole("button", { name: "Link this key to my account" }),
    keys,
  );
  await expect(keys).toContainText(`Linked to ${TRADER}`, { timeout: 40_000 });
});
