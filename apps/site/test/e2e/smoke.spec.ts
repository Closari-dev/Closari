// The M5b smoke (spec §10.2): the live build on anvil, the stub API and the EIP-6963 test wallet.
// Tests share one chain and run in file order (workers: 1). Their numbers follow the brief; the order
// differs where a test needs an earlier one's state (8 stakes before 6 checks that unstaking stays open).
// `site:e2e:real` runs the same tests against the M5a indexer and API (real-stack.ts). Its /__control switches
// use the real mechanisms (a trusted country header, the relay's database pause flag, an API restart with a
// fee cap below the base fee), so every test runs in both modes; where the real stack differs, the test says so.
import { settlement } from "@closari/core";
import { type Browser, expect, type Page, test } from "@playwright/test";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  type Hex,
  http,
  keccak256,
  parseAbi,
  toBytes,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { installCspListener, installWallet } from "./wallet-shim.ts";

const RPC = "http://127.0.0.1:18701";
const API = "http://127.0.0.1:18702";
// anvil's public test mnemonic (README.md): account 1 trades, account 2 is DeployLocal's guardian.
const MNEMONIC = "test test test test test test test test test test test junk";
const TRADER = mnemonicToAccount(MNEMONIC, { addressIndex: 1 }).address;
const GUARDIAN = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
const DATE = "2026-11-25";
const REAL = process.env.CLOSARI_E2E_STACK === "real";
// The real stack's final day is the one before DATE (chain-setup.ts SETTLED_DATE): the indexer builds its proof
// bundle from the keeper's mock Chainlink rounds. The stub serves its fixture bundle for DATE.
const SETTLED_DATE = REAL ? "2026-11-24" : DATE;
const SHARE = 1_000_000n; // 6-decimal share base units

const reader = createPublicClient({ chain: foundry, transport: http(RPC), cacheTime: 0 });
const factoryAbi = parseAbi(["function guardianVoid(address market, bytes32 reasonHash)"]);
const balanceAbi = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const sharesAbi = parseAbi([
  "function shares(address account, uint8 outcome) view returns (uint256)",
]);
const usdgOfAbi = parseAbi(["function USDG() view returns (address)"]);
const authorizationAbi = parseAbi([
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);
const claimableAbi = parseAbi(["function claimable(address account) view returns (uint256)"]);

type Market = { address: Address; ticker: string; kind: string; edges8: string[]; token: Address };

/** The market /terminal/nvda opens: NVDA's +1.5% strike (the fourth of six ABOVE strikes, ascending). */
async function nvdaStrike(): Promise<Market> {
  // The real API lists every indexed day (the settled day too): DATE's markets only.
  const res = await fetch(`${API}/v1/markets?ticker=NVDA&kind=ABOVE&date=${DATE}`);
  const list = ((await res.json()) as { data: Market[] }).data;
  list.sort((a, b) => Number(BigInt(a.edges8[0] ?? 0) - BigInt(b.edges8[0] ?? 0)));
  expect(list).toHaveLength(6);
  return list[3] as Market;
}

const yesShares = async (m: Address) =>
  reader.readContract({
    address: m,
    abi: sharesAbi,
    functionName: "shares",
    args: [TRADER, 1],
  });

async function factoryAddress(): Promise<Address> {
  const res = await fetch(`${API}/v1/markets?ticker=NVDA`);
  const m = ((await res.json()) as { data: Market[] }).data[0] as Market;
  return reader.readContract({
    address: m.address,
    abi: parseAbi(["function factory() view returns (address)"]),
    functionName: "factory",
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

// No console error is expected by default. A test that provokes one adds it with `expectNoise`,
// giving the reason; anything else fails the test.
let expectedNoise: RegExp[] = [];
function expectNoise(re: RegExp, _reason: string): void {
  expectedNoise.push(re);
}

function watch(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  return errors;
}

async function assertClean(page: Page, errors: string[]): Promise<void> {
  expect(errors.filter((e) => !expectedNoise.some((re) => re.test(e)))).toEqual([]);
  const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []);
  expect(csp).toEqual([]);
}

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  await control({ geoBlocked: false, relayEnabled: true, relayRefuse: null });
  expectedNoise = [];
  errors = watch(page);
  await installWallet(page, { rpc: RPC, account: TRADER, startChainId: 1 });
});

test.afterEach(async ({ page }) => {
  await assertClean(page, errors);
});

/** Opens the connect dialog, picks the test wallet, then switches to the devnet. */
async function connect(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Connect wallet" });
  await dialog.getByRole("button", { name: "Test wallet" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Switch to Local devnet" }).first().click();
  await expect(page.getByRole("button", { name: `Wallet ${TRADER}` })).toBeVisible();
  await expect(page.getByRole("button", { name: "Switch to Local devnet" })).toHaveCount(0);
}

const ticket = (page: Page) => page.getByRole("complementary", { name: "Order ticket" });
const tracker = (page: Page) => page.getByRole("region", { name: "Transactions" });
const panel = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** A tracker row for `label` that reached "Confirmed in block N" (a signature: "Confirmed", no block). */
async function expectConfirmed(page: Page, label: string, mined = true): Promise<void> {
  const row = tracker(page).getByRole("listitem").filter({ hasText: label }).last();
  await expect(row).toContainText(mined ? /Confirmed in block \d+/ : /Confirmed$/, {
    timeout: 30_000,
  });
}

async function openTerminal(page: Page): Promise<void> {
  await page.goto("/terminal/nvda");
  await connect(page);
  await expect(ticket(page).getByText(/Quote at block \d+/)).toBeVisible({ timeout: 30_000 });
}

async function reviewBuy(page: Page, shares: string): Promise<void> {
  const t = ticket(page);
  await t.getByRole("button", { name: "Buy", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to buy").fill(shares);
  await expect(t.getByText(/Quote at block \d+/)).toBeVisible();
  const review = t.getByRole("button", { name: "Review buy" });
  await expect(review).toBeEnabled({ timeout: 30_000 });
  await review.click();
}

const review = (page: Page) => page.getByRole("dialog", { name: /^(Buy|Sell) \d+ shares$/ });

test("1. the paper desk in a live build makes no request to anvil or the API", async ({ page }) => {
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  await page.goto("/paper/nvda");
  await expect(page.getByText("Paper", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect wallet" })).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(2_000);
  expect(urls.filter((u) => u.includes(":18701") || u.includes(":18702"))).toEqual([]);
});

test("1b. a live build's paper links open the paper terminal, whose own links stay on it", async ({
  page,
}) => {
  await page.goto("/field/faq");
  const links = page.getByRole("link", { name: /Open the paper terminal/ });
  await expect(links).toHaveCount(2); // the chapter's and the footer's
  for (const link of await links.all()) await expect(link).toHaveAttribute("href", "/paper/nvda");
  await links.last().click();
  await expect(page).toHaveURL(/\/paper\/nvda$/);
  await page.getByRole("link", { name: /^−3% strike/ }).click();
  await expect(page).toHaveURL(/\/paper\/nvda\?level=-300$/);
  await expect(page.getByText("Paper", { exact: true }).first()).toBeVisible();
});

test("2. terminal: connect, switch chain, live prices and a quote at a block", async ({ page }) => {
  await openTerminal(page);
  await expect(ticket(page).getByRole("button", { name: /^Yes\s*\d+(\.\d+)?¢$/ })).toBeVisible();
  await expect(ticket(page).getByText(/Quote at block \d+/)).toBeVisible();
});

test("3. buy 10 Yes through the relay; outcome 1 on chain; the portfolio lists it", async ({
  page,
}) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await openTerminal(page);
  await reviewBuy(page, "10");
  await expect(review(page)).toContainText("Signed order");
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expectConfirmed(page, "Sign the order", false);
  await expectConfirmed(page, "Relay the order");
  await expect(ticket(page)).toContainText("Bought 10 Yes shares. Sent by the Closari relayer.");
  expect(await yesShares(m.address)).toBe(before + 10n * SHARE);

  await page.goto("/portfolio");
  const positions = panel(page, "Positions");
  const row = positions.getByRole("row").filter({ hasText: `NVDA · Strike · ${DATE}` });
  await expect(row).toContainText("Yes", { timeout: 30_000 });
  // Columns: market, outcome, shares, state, halt. The shares cell is exactly the on-chain balance.
  await expect(row.getByRole("cell").nth(2)).toHaveText(String((before + 10n * SHARE) / SHARE));
});

test("4. with the relay off, buy 10 Yes directly: approval, then buy", async ({ page }) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await control({ relayEnabled: false });
  await openTerminal(page);
  await reviewBuy(page, "10");
  await expect(review(page)).toContainText("Sent from your wallet");
  await expect(review(page)).not.toContainText("Signed order");
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expectConfirmed(page, "Approve USDG");
  await expectConfirmed(page, "Buy shares");
  await expect(ticket(page)).toContainText("Bought 10 Yes shares. Sent from your wallet.");
  expect(await yesShares(m.address)).toBe(before + 10n * SHARE);
  // The direct path signs nothing.
  await expect(
    tracker(page).getByRole("listitem").filter({ hasText: "Sign the order" }),
  ).toHaveCount(0);
});

test("5. sell 5 Yes", async ({ page }) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await openTerminal(page);
  const t = ticket(page);
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to sell").fill("5");
  const reviewSell = t.getByRole("button", { name: "Review sell" });
  await expect(reviewSell).toBeEnabled({ timeout: 30_000 });
  await reviewSell.click();
  await review(page).getByRole("button", { name: "Confirm sell" }).click();
  await expectConfirmed(page, "Sell shares");
  await expect(t).toContainText("Sold 5 Yes shares.");
  expect(await yesShares(m.address)).toBe(before - 5n * SHARE);
});

test("5b. the relay refuses a signed order (RELAY_FEE_CAP): sent once from the wallet", async ({
  page,
}) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await control({ relayRefuse: "RELAY_FEE_CAP" });
  expectNoise(/status of 503/, "Chrome logs the relay's 503 RELAY_FEE_CAP answer as a failed load");
  // The intent id the site sent to the relay: its EIP-3009 nonce.
  const relayed: Hex[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/v1/trades/relay")) {
      relayed.push((req.postDataJSON() as { intentId: Hex }).intentId);
    }
  });
  await openTerminal(page);
  await reviewBuy(page, "10");
  await expect(review(page)).toContainText("Signed order");
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expectConfirmed(page, "Sign the order", false);
  const dialog = review(page);
  await expect(dialog).toContainText("Network fees are above the relay's limit right now.");
  await expect(dialog.getByRole("button", { name: "Try again later" })).toBeVisible();
  const send = dialog.getByRole("button", { name: "Send this signed order from your wallet" });
  await expect(send).toBeEnabled({ timeout: 30_000 });
  // B39: nothing was filled before the user chose to send it.
  expect(await yesShares(m.address)).toBe(before);
  await send.click();
  await expectConfirmed(page, "Buy shares");
  await expect(ticket(page)).toContainText("Bought 10 Yes shares. Sent from your wallet.");
  expect(await yesShares(m.address)).toBe(before + 10n * SHARE);
  // The single-use authorization the user signed is the one that was used, on chain.
  expect(relayed).toHaveLength(1);
  const usdg = await reader.readContract({
    address: m.address,
    abi: usdgOfAbi,
    functionName: "USDG",
  });
  const used = await reader.readContract({
    address: usdg,
    abi: authorizationAbi,
    functionName: "authorizationState",
    args: [TRADER, relayed[0] as Hex],
  });
  expect(used).toBe(true);
});

test("7. pool: deposit 100 USDG, then queue a withdrawal of 1 share", async ({ page }) => {
  await page.goto("/pool");
  await connect(page);
  const deposit = panel(page, "Deposit");
  await deposit.getByLabel("USDG to deposit").fill("100");
  await deposit.getByRole("button", { name: "Deposit", exact: true }).click();
  await expectConfirmed(page, "Approve USDG");
  await expectConfirmed(page, "Deposit");
  await expect(deposit).toContainText(/Deposited 100(\.0+)? USDG/);

  const queued = panel(page, "Queued withdrawal");
  await queued.getByLabel("Pool shares to queue").fill("1");
  const request = queued.getByRole("button", { name: "Request withdrawal" });
  await expect(request).toBeEnabled({ timeout: 30_000 });
  await request.click();
  await expectConfirmed(page, "Request withdrawal");
  await expect(queued).toContainText(/Queued 1(\.0+)? pool shares/);
});

/** The API's pool answer with some fields replaced: states that the devnet's chain cannot be in. */
async function withPool(page: Page, over: Record<string, unknown>): Promise<void> {
  await page.unroute(`${API}/v1/pool`);
  await page.route(`${API}/v1/pool`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: Record<string, unknown> };
    await route.fulfill({ response, json: { ...body, data: { ...body.data, ...over } } });
  });
}

for (const [name, width, height] of [
  ["phone", 375, 812],
  ["desktop", 1440, 1000],
] as const) {
  test(`7b. pool page on a ${name}: opening, order, risks, return and delay`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const opening = { amount: "7150000000", heldAmount: "3200000000", listed: false };
    await withPool(page, { opening, dayLoss: null, timelock: { minDelaySeconds: 3_600 } });
    const overflow = () =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
    await page.goto("/pool");
    const progress = panel(page, "Opening");
    await expect(progress).toBeVisible();
    expect(await overflow()).toBe(0);
    await connect(page);
    await expect(progress).toContainText("Markets open when the pool reaches 7,150.00 USDG.");
    await expect(progress.getByRole("progressbar")).toHaveAttribute("value", "44");
    const deposit = panel(page, "Deposit");
    await expect(deposit).toContainText("You can lose part or all of a deposit.");
    await expect(deposit).toContainText("waits at least 1 hour before it takes effect.");
    await expect(panel(page, "Pool return")).toContainText("No history yet");
    await expect(panel(page, "What the pool can lose")).toContainText(
      "No market has been listed yet",
    );

    // The opening, then the forms, then the information, the details last; on a phone all in one column.
    const top = async (title: string) => (await panel(page, title).boundingBox())?.y ?? Number.NaN;
    const order = ["Opening", "Deposit", "Withdraw now", "Queued withdrawal"];
    const info = ["Pool return", "Where it comes from", "What the pool can lose", "Details"];
    for (const titles of name === "phone" ? [[...order, ...info]] : [order, info]) {
      const ys = await Promise.all(titles.map(top));
      expect(ys).toEqual([...ys].sort((a, b) => a - b));
    }
    expect(await overflow()).toBe(0);
    await deposit.getByLabel("USDG to deposit").fill("1");
    const button = deposit.getByRole("button", { name: "Deposit", exact: true });
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await button.click({ trial: true });

    // Open, after a loss, and with a timelock that could not be read.
    const days = { from: 1_794_949_200, to: 1_795_554_000 };
    await withPool(page, {
      opening: { ...opening, listed: true },
      poolReturn: { days7: { ...days, bps: -210 }, days30: null, note: "" },
      dayLoss: { date: DATE, markets: 15, budget: "1950000000" },
      timelock: { minDelaySeconds: null },
    });
    await page.reload();
    await expect(panel(page, "Pool return")).toContainText("Last 7 days: −2.10%");
    await expect(panel(page, "What the pool can lose")).toContainText("1,950.00 USDG");
    await expect(deposit).toContainText("could not be read from the chain");
    await expect(progress).toHaveCount(0);
    expect(await overflow()).toBe(0);
  });
}

test("7c. the landing page and the menu lead to the pool, with the opening progress", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const opening = { amount: "7150000000", heldAmount: "3200000000", listed: false };
  await withPool(page, { opening });
  await page.goto("/");
  const entry = page.getByRole("main").getByRole("link", { name: /Users fund every market/ });
  await expect(entry).toContainText("3,200.00 of 7,150.00 USDG to open", {
    timeout: 30_000,
  });
  await entry.click();
  await expect(page).toHaveURL(/\/pool$/);
  await expect(panel(page, "Opening")).toBeVisible();

  await page.goto("/");
  // The last parts of the page replace the header when they arrive, and an open menu with it.
  await expect(entry).toBeVisible({ timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const menu = page.getByRole("navigation", { name: "Mobile" });
  await menu.getByRole("link", { name: /Pool/ }).click();
  await expect(page).toHaveURL(/\/pool$/);

  // Once a market has been listed only the sentence stays.
  await withPool(page, { opening: { ...opening, listed: true } });
  await page.goto("/");
  await expect(entry).toBeVisible({ timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await expect(entry.getByRole("progressbar")).toHaveCount(0);
});

test("8. staking: stake 1000 CLSR (warming up), then unstake 500", async ({ page }) => {
  await page.goto("/staking");
  await connect(page);
  const stake = panel(page, "Stake");
  await stake.getByLabel("CLSR to stake").fill("1000");
  const stakeButton = stake.getByRole("button", { name: "Stake", exact: true });
  await expect(stakeButton).toBeEnabled({ timeout: 30_000 });
  await stakeButton.click();
  await expectConfirmed(page, "Approve CLSR");
  await expectConfirmed(page, "Stake");
  // The amount in the contract's Staked event.
  await expect(stake).toContainText("Staked 1,000.00 CLSR. It counts after the 7-day warm-up.");
  const mine = panel(page, "Your stake");
  await expect(mine.getByRole("definition").filter({ hasText: /1,000/ }).first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(mine).toContainText(/Warming up\s*1,000/);

  const unstake = panel(page, "Unstake");
  await unstake.getByLabel("CLSR to unstake").fill("500");
  const unstakeButton = unstake.getByRole("button", { name: "Unstake", exact: true });
  await expect(unstakeButton).toBeEnabled({ timeout: 30_000 });
  await unstakeButton.click();
  await expectConfirmed(page, "Unstake");
  await expect(unstake).toContainText("500.00 CLSR left your stake.");
  await expect(mine).toContainText(/Warming up\s*500/, { timeout: 30_000 });
});

test("6. geo blocked: buy, deposit and stake refused; sell and unstake stay open", async ({
  page,
}) => {
  await control({ geoBlocked: true });
  await openTerminal(page);
  const banner = page.getByRole("region", { name: "Region" });
  await expect(banner).toContainText("New positions are not available from your region (FR).");
  const t = ticket(page);
  await t.getByRole("button", { name: "Buy", exact: true }).click();
  await expect(t.getByRole("status")).toContainText(
    "New positions are not available from your region.",
  );
  await expect(t.getByRole("button", { name: "Review buy" })).toHaveCount(0);
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to sell").fill("1");
  await expect(t.getByRole("button", { name: "Review sell" })).toBeEnabled({ timeout: 30_000 });

  await page.goto("/pool");
  const deposit = panel(page, "Deposit");
  await expect(deposit).toContainText("New positions are not available from your region.");
  await expect(deposit.getByRole("button", { name: "Deposit", exact: true })).toHaveCount(0);

  await page.goto("/staking");
  const stake = panel(page, "Stake");
  await expect(stake).toContainText("New stakes are not available from your region.");
  await expect(stake.getByRole("button", { name: "Stake", exact: true })).toHaveCount(0);
  const unstake = panel(page, "Unstake");
  await unstake.getByLabel("CLSR to unstake").fill("1");
  await expect(unstake.getByRole("button", { name: "Unstake", exact: true })).toBeEnabled({
    timeout: 30_000,
  });
});

test("9. guardian void: claim from the portfolio; the claimable row goes and USDG goes up", async ({
  page,
}) => {
  const m = await nvdaStrike();
  const factory = await factoryAddress();
  const guardian = createWalletClient({ account: GUARDIAN, chain: foundry, transport: http(RPC) });
  const hash = await guardian.writeContract({
    address: factory,
    abi: factoryAbi,
    functionName: "guardianVoid",
    args: [m.address, keccak256(toBytes("e2e"))],
  });
  expect((await reader.waitForTransactionReceipt({ hash })).status).toBe("success");
  const usdg = await reader.readContract({
    address: m.address,
    abi: usdgOfAbi,
    functionName: "USDG",
  });
  const balance = () =>
    reader.readContract({
      address: usdg,
      abi: balanceAbi,
      functionName: "balanceOf",
      args: [TRADER],
    });
  const before = await balance();

  await page.goto("/portfolio");
  await connect(page);
  const claims = panel(page, "Claims");
  const claim = claims.getByRole("button", { name: `Claim NVDA ${DATE}` });
  await expect(claim).toBeVisible({ timeout: 30_000 });
  await claim.click();
  await expectConfirmed(page, "Claim payout");
  await expect(claims.getByRole("button", { name: `Claim NVDA ${DATE}` })).toHaveCount(0, {
    timeout: 30_000,
  });
  await expect(claims).toContainText("Nothing to claim.");
  expect(await balance()).toBeGreaterThan(before);
  expect(
    await reader.readContract({
      address: m.address,
      abi: claimableAbi,
      functionName: "claimable",
      args: [TRADER],
    }),
  ).toBe(0n);
});

test("10. settlement page: the browser checks the record, and the chain where it can", async ({
  page,
}) => {
  await page.goto(`/settlements/NVDA/${SETTLED_DATE}`);
  // The whole §11.9 rule (settlement, halt and void sentences), then the feed-step note.
  const rule = panel(page, "How this price is set");
  for (const part of [settlement.SETTLEMENT_RULE, settlement.HALT_RULE, settlement.VOID_RULE])
    await expect(rule).toContainText(part, { timeout: 30_000 });
  await expect(rule).toContainText(settlement.FEED_STEP_NOTE);
  const check = panel(page, "Browser check");
  await check.getByRole("button", { name: "Check in this browser" }).click();
  // Level 1 on the record alone, on both stacks (core's levelText).
  await expect(check).toContainText(
    "Rule-checked. The round in this record is the last Chainlink round written at or before the bell",
    { timeout: 30_000 },
  );
  if (REAL) {
    // The indexer's bundle names the anvil feed: level 2 through the site's RPC, read by this browser.
    await expect(check).toContainText(
      "Rule-checked against the chain. The same round and the round after it were read from the Chainlink feed by this browser.",
    );
    // The reads happened, so the note says what was read (never claimed when the feed could not be read).
    await expect(check).toContainText("This check read the close round");
    await expect(check).not.toContainText("could not read part of the Chainlink feed");
  } else {
    // The stub's fixture names a feed with no contract on the stub's anvil: the chain run is skipped, and says so.
    await expect(check).toContainText("The chain check did not run");
  }
});

test("10b. a record that the indexer could not build shows its reason", async ({ page }) => {
  await page.route(`${API}/v1/settlements/NVDA/${SETTLED_DATE}`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: Record<string, unknown> };
    const { token, ticker, dayId, date, summary, verification } = body.data;
    // The stub that apps/indexer stores (proofs/bundle.ts storeIncomplete): no close and no markets.
    const data = { incomplete: true, reason: "no DayListed row is indexed for the day" };
    await route.fulfill({
      response,
      json: { ...body, data: { ...data, token, ticker, dayId, date, summary, verification } },
    });
  });
  await page.goto(`/settlements/NVDA/${SETTLED_DATE}`);
  await expect(panel(page, "Settlement")).toContainText(
    "Closari's indexer stored this record as incomplete: no DayListed row is indexed for the day.",
    { timeout: 30_000 },
  );
  await expect(page.getByText("Bell at")).toHaveCount(0);
});

test("11. status shows the indexer lag and the relay state; stats the pre-launch banner", async ({
  page,
}) => {
  await page.goto("/status");
  await expect(page.getByText("Lag", { exact: true })).toBeVisible({ timeout: 30_000 });
  // The stub reports no lag; the real indexer polls every 500 ms behind a block a second, so a block or two.
  await expect(page.locator("dt", { hasText: /^Lag$/ }).locator("xpath=..")).toContainText(
    REAL ? /\d+ blocks? \(\d+ s\)/ : "0 blocks (0 s)",
  );
  await expect(page.locator("dt", { hasText: /^Relay$/ }).locator("xpath=..")).toContainText("On");
  const nvda = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: `NVDA settlement for ${SETTLED_DATE}` }) });
  // The settled day's NVDA row: a bundle whose checks passed (the row's verifyOk), recomputed. The stub serves its
  // level-1 fixture; the real indexer's level depends on what its RPC serves (Task 8: 2 or 3 on anvil).
  await expect(nvda).toContainText(
    REAL
      ? /Level [1-3], (rule-checked|checked against the chain|checked at the settlement block)/
      : "Level 1, rule-checked",
  );
  await expect(nvda).toContainText("Matches the on-chain result");
  await page.goto("/stats");
  await expect(page.getByText("Notice · Pre-launch")).toBeVisible({ timeout: 30_000 });
});

test("11b. the settlements form opens on the last final day and keeps the date the reader picks", async ({
  page,
}) => {
  // The API's own answer plus a day after its bell that nobody has settled yet; `settled` then makes it final.
  const WAITING = "2026-11-27";
  let settled = false;
  await page.clock.install();
  await page.route(`${API}/v1/status`, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: { settlement: Record<string, unknown>[] } };
    const nvda = body.data.settlement.find((s) => s.ticker === "NVDA");
    body.data.settlement.push({ ...nvda, date: WAITING, final: settled });
    await route.fulfill({ response, json: body });
  });
  await page.goto("/settlements");
  const form = page.getByRole("form", { name: "Find a settlement" });
  const date = form.getByLabel("Trading day");
  const waiting = page
    .getByRole("row")
    .filter({ has: page.getByRole("link", { name: `NVDA settlement for ${WAITING}` }) });
  await expect(waiting).toContainText("Not final", { timeout: 30_000 });
  await expect(date).toHaveValue(SETTLED_DATE);

  // The next refresh (every 30 s) brings a newer final day: the picked date stays.
  await date.fill("2026-11-20");
  settled = true;
  await page.clock.fastForward(31_000);
  await expect(waiting).not.toContainText("Not final", { timeout: 30_000 });
  await expect(date).toHaveValue("2026-11-20");
  await date.fill(SETTLED_DATE);
  await form.getByRole("button", { name: "Open settlement" }).click();
  await expect(page).toHaveURL(new RegExp(`/settlements/nvda/${SETTLED_DATE}$`));
  await expect(panel(page, "How this price is set")).toBeVisible({ timeout: 30_000 });
});

test("12. the preview sends a CSP that allows the API's stream", async ({ page, request }) => {
  const res = await request.get("/");
  expect(res.ok()).toBe(true);
  const csp = res.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("ws://127.0.0.1:18702");
  await page.goto("/");
});

test("13. without a wallet, the connect dialog lists the catalog in B40 order, each to install", async ({
  browser,
}) => {
  const { page: bare, close } = await plainPage(browser);
  try {
    const plainErrors = watch(bare);
    await bare.goto("/terminal/nvda");
    await bare.getByRole("button", { name: "Connect wallet" }).first().click();
    const dialog = bare.getByRole("dialog", { name: "Connect wallet" });
    const rows = dialog.getByRole("list").first().getByRole("listitem");
    const names = [
      "Robinhood Wallet",
      "MetaMask",
      "Coinbase Wallet",
      "Rabby",
      "Trust Wallet",
      "SafePal",
      "OKX Wallet",
      "Phantom",
    ];
    await expect(rows).toHaveCount(names.length);
    for (const [i, name] of names.entries()) {
      await expect(rows.nth(i)).toContainText(name);
      await expect(rows.nth(i).getByRole("link", { name: `Install ${name}` })).toBeVisible();
    }
    await expect(dialog.getByText("Detected")).toHaveCount(0);
    await assertClean(bare, plainErrors);
  } finally {
    await close();
  }
});

async function plainPage(browser: Browser): Promise<{ page: Page; close(): Promise<void> }> {
  const ctx = await browser.newContext({ baseURL: "http://127.0.0.1:18703" });
  const page = await ctx.newPage();
  await installCspListener(page);
  return { page, close: () => ctx.close() };
}

test("14. recovery pages render; the footer and the status page link to them", async ({ page }) => {
  await page.goto("/recovery");
  await expect(
    page.getByRole("heading", { level: 1, name: "Keep access to your funds" }),
  ).toBeVisible();
  const footer = page.getByRole("contentinfo");
  await expect(footer.getByRole("link", { name: "Keep access to your funds" })).toHaveAttribute(
    "href",
    "/recovery",
  );
  await expect(footer.getByRole("link", { name: "If Closari stops" })).toHaveAttribute(
    "href",
    "/if-closari-stops",
  );
  await page.goto("/if-closari-stops");
  await expect(
    page.getByRole("heading", { level: 1, name: "What happens if the Closari service stops" }),
  ).toBeVisible();
  await page.goto("/status");
  await expect(
    page.getByRole("link", { name: "What happens if the Closari service stops" }),
  ).toHaveAttribute("href", "/if-closari-stops");
});
