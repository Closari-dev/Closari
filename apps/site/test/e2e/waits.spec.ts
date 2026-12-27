// A public node puts reads off whenever it likes (HTTP 429). For every action of the site: a click at such a moment is not
// lost and does not fail, the page says what it waits for, and the action goes on by itself once the node answers. And until
// the page knows the contracts, every button waits with the reason beside it. Whoever leaves during such a wait is not asked
// for anything afterwards. Stub stack only; before without-staking.spec.ts,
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
import { changeAccount, installWallet } from "./wallet-shim.ts";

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
const [TRADER, GUARDIAN, OTHER] = [at(1).address, at(2), at(8).address];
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
/** The visitor's wallet: what it was asked to sign or send, and whether it lets the page wait for the answer. */
let wallet: { account: Address; asked: string[]; hold: Promise<void> | null };
let errors: string[] = [];
test.beforeEach(async ({ page }) => {
  await control({ geoBlocked: false, relayEnabled: true, relayRefuse: null });
  errors = [];
  page.on("console", (m) => {
    const isPutOff = /status of 429/.test(m.text()) && m.location().url === GATEWAY;
    if (m.type() === "error" && !isPutOff) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  const w = {
    ...{ rpc: RPC, account: TRADER as Address, startChainId: 1 },
    asked: [] as string[],
    hold: null as Promise<void> | null,
    onPrompt: async (method: string) => {
      w.asked.push(method);
      await w.hold;
    },
  };
  wallet = w;
  await installWallet(page, w);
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

/** What the visitor's wallet was asked to sign or send since the test began. */
const prompts = () => wallet.asked.length;
/** By the page's own links: the app stays loaded. */
const visit = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "App" }).getByRole("link", { name, exact: true }).click();
const stopped = (page: Page, label: string) =>
  panel(page, "Transactions")
    .getByRole("listitem")
    .filter({ hasText: label })
    .filter({ hasText: "Stopped, because you left the page or closed the order." });
const poolShares = () =>
  reader.readContract({
    address: c.pool,
    abi: housePoolAbi,
    functionName: "balanceOf",
    args: [TRADER],
  });
async function fillDeposit(page: Page): Promise<Locator> {
  const form = panel(page, "Deposit");
  await form.getByLabel("USDC to deposit").fill("20", { timeout: 45_000 });
  await form.getByRole("checkbox").first().check();
  const again = form.getByRole("checkbox", { name: /Deposit all the same/ });
  if (await again.isVisible()) await again.check();
  return form.getByRole("button", { name: "Deposit", exact: true });
}

test("a deposit whose page was left during the wait is stopped, and the next one is the only one", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/pool");
  await connect(page);
  const before = await poolShares();
  const form = panel(page, "Deposit");
  const button = await fillDeposit(page);
  await expect(button).toBeEnabled();
  node.isOff = true;
  await button.click();
  await expect(form).toContainText(BUSY, { timeout: 20_000 });
  await visit(page, "Portfolio");
  await expect(stopped(page, "Deposit")).toHaveCount(1);
  await visit(page, "Pool");
  await expect(stopped(page, "Deposit")).toHaveCount(1);
  node.isOff = false;

  await (await fillDeposit(page)).click();
  await confirmed(page, "Deposit");
  await expect(form).toContainText("Deposited 20.00 USDC.");
  // The first one's reads have their answers by now: nothing comes of it.
  await page.waitForTimeout(5_000);
  expect(wallet.asked).toEqual(["eth_sendTransaction", "eth_sendTransaction"]); // approval and deposit
  const got = (await poolShares()) - before;
  expect(got).toBeGreaterThan(0n);
  expect(got).toBeLessThan(30_000_000n);
});

test("what the wallet was asked for goes on without its page, and holds back every other action", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/pool");
  await connect(page);
  const queued = panel(page, "Queued withdrawal");
  await queued.getByLabel("Pool shares to queue").fill("11", { timeout: 45_000 });
  let answer = () => {};
  wallet.hold = new Promise<void>((r) => {
    answer = r;
  });
  await queued.getByRole("button", { name: "Request withdrawal" }).click({ timeout: 30_000 });
  const row = panel(page, "Transactions")
    .getByRole("listitem")
    .filter({ hasText: "Request withdrawal" });
  await expect(row).toContainText("Waiting for the wallet", { timeout: 30_000 });
  await visit(page, "Staking");
  await expect(row).toContainText("Waiting for the wallet");
  await expect(row).toContainText("Nothing in your wallet? Check its activity, then reload.", {
    timeout: 75_000,
  });
  const stake = panel(page, "Stake");
  await stake.getByLabel("CLSR to stake").fill("10");
  const button = stake.getByRole("button", { name: "Stake", exact: true });
  await expect(button).toBeEnabled({ timeout: 45_000 });
  await button.click();
  await expect(stake).toContainText("Another action is still open: Request withdrawal.");
  // Also over the paper pages, which have no live parts.
  await page.evaluate(() => {
    history.pushState(null, "", "/paper/nvda");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(panel(page, "Transactions")).toHaveCount(0);
  await page.goBack();
  await expect(row).toContainText("Waiting for the wallet", { timeout: 30_000 });
  expect(prompts()).toBe(1);
  wallet.hold = null;
  answer();
  await confirmed(page, "Request withdrawal");
  await expect(row).toHaveCount(1);
  expect(prompts()).toBe(1);
});

test("an order whose review was closed during the wait is stopped, and the next one goes", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/terminal/spy");
  await connect(page);
  const review = reviewOf(page);
  await order(page, "Buy", SIZE.least);
  const confirm = review.getByRole("button", { name: "Confirm buy" });
  await expect(confirm).toBeEnabled();
  node.isOff = true;
  await confirm.click();
  await expect(review).toContainText(BUSY, { timeout: 20_000 });
  await review.getByRole("button", { name: "Close review" }).click();
  await expect(review).toHaveCount(0);
  await expect(stopped(page, "Buy shares")).toHaveCount(1);
  node.isOff = false;
  await page.waitForTimeout(6_000);
  expect(wallet.asked).toEqual([]);

  await order(page, "Sell", SIZE.least);
  await review.getByRole("button", { name: "Confirm sell" }).click();
  await confirmed(page, "Sell shares");
  expect(wallet.asked).toEqual(["eth_sendTransaction"]);
});

test("another account in the wallet during the wait: nothing is asked for the old one", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/pool");
  await connect(page);
  const form = panel(page, "Deposit");
  const button = await fillDeposit(page);
  await expect(button).toBeEnabled();
  node.isOff = true;
  await button.click();
  await expect(form).toContainText(BUSY, { timeout: 20_000 });
  await changeAccount(page, wallet, OTHER);
  await expect(page.getByRole("button", { name: `Wallet ${OTHER}` })).toBeVisible();
  node.isOff = false;
  await expect(form).toContainText(
    "Stopped, because the account or the network in your wallet has changed.",
    { timeout: 45_000 },
  );
  expect(wallet.asked).toEqual([]);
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
