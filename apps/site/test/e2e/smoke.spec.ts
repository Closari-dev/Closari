// The M5b smoke (spec §10.2): the live build on anvil, the stub API and the EIP-6963 test wallet.
// Tests share one chain and run in file order (workers: 1). Their numbers follow the brief; the order
// differs where a test needs an earlier one's state (8 stakes before 6 checks that unstaking stays open).
// `site:e2e:real` runs the same tests against the M5a indexer and API (real-stack.ts). Its /__control switches
// use the real mechanisms (a trusted country header, the relay's database pause flag, an API restart with a
// fee cap below the base fee), so every test runs in both modes; where the real stack differs, the test says so.
import { housePoolAbi, lMSRMarketAbi, poolCopy, settlement } from "@closari/core";
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import {
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  type Hex,
  http,
  keccak256,
  parseAbi,
  toBytes,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { exactUsdg, formatShares, formatUsdg } from "../../src/live/format.ts";
import { entryOf } from "../../src/live/pool-state.ts";
import { launch } from "../../src/markets.js";
import { base, SIZE, SMALL } from "./template.ts";
import { installCspListener, installWallet } from "./wallet-shim.ts";

const RPC = "http://127.0.0.1:18701";
const API = "http://127.0.0.1:18702";
// anvil's public test mnemonic (README.md): account 1 trades, account 2 is DeployLocal's guardian.
const MNEMONIC = "test test test test test test test test test test test junk";
const TRADER = mnemonicToAccount(MNEMONIC, { addressIndex: 1 }).address;
const GUARDIAN = mnemonicToAccount(MNEMONIC, { addressIndex: 2 });
const DATE = "2026-11-25";
const CORS = { "access-control-allow-origin": "*" };
const REAL = process.env.CLOSARI_E2E_STACK === "real";
/** A folder for pictures of the deposit form. */
const SHOTS = process.env.CLOSARI_E2E_SHOTS;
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

/** The market that a ticker's terminal opens: the launch's one market, or the +1.5% strike (the fourth of six ABOVE
 *  strikes, ascending). */
async function strikeOf(ticker: string): Promise<Market> {
  // The real API lists every indexed day (the settled day too): DATE's markets only.
  const res = await fetch(`${API}/v1/markets?ticker=${ticker}&kind=ABOVE&date=${DATE}`);
  const list = ((await res.json()) as { data: Market[] }).data;
  list.sort((a, b) => Number(BigInt(a.edges8[0] ?? 0) - BigInt(b.edges8[0] ?? 0)));
  expect(list).toHaveLength(SMALL ? 1 : 6);
  return list[SMALL ? 0 : 3] as Market;
}
const nvdaStrike = () => strikeOf("NVDA");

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
  // A request that an interception still holds when the test ends would fail the next test.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

/** How far the page is wider than the screen. */
const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** Opens the connect dialog, picks the test wallet, then switches to the devnet. */
async function connect(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Connect wallet" });
  await dialog.getByRole("button", { name: "Test wallet" }).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Switch to Closari test network" }).first().click();
  await expect(page.getByRole("button", { name: `Wallet ${TRADER}` })).toBeVisible();
  await expect(page.getByRole("button", { name: "Switch to Closari test network" })).toHaveCount(0);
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

const review = (page: Page) => page.getByRole("dialog", { name: /^(Buy|Sell) [\d.,]+ shares$/ });

test("1. the paper desk in a live build makes no request to anvil or the API", async ({ page }) => {
  const urls: string[] = [];
  page.on("request", (r) => urls.push(r.url()));
  await page.goto("/paper/nvda");
  await expect(page.getByText("Paper", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect wallet" })).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(2_000);
  expect(urls.filter((u) => /:1870[127]/.test(u))).toEqual([]);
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

test("1c. the live market index lists the launch's stocks, and each opens the live terminal", async ({
  page,
}) => {
  await page.goto("/markets");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `Markets(${String(launch.tickers.length).padStart(2, "0")})`,
  );
  await expect(page.getByText(/^One market a stock on each trading day, for NVDA/)).toBeVisible();
  const cards = page.locator("a.market-card");
  await expect(cards).toHaveCount(launch.tickers.length);
  for (const [i, ticker] of launch.tickers.entries())
    await expect(cards.nth(i)).toHaveAttribute("href", `/terminal/${ticker.toLowerCase()}`);
  await expect(page.getByRole("button", { name: "Range" })).toHaveCount(0);
  await page.getByLabel("Find a stock token").fill("AMD");
  await expect(page.getByText("No token matches")).toBeVisible();
  await page.getByLabel("Find a stock token").fill("");
  await cards.first().click();
  await expect(page).toHaveURL(/\/terminal\/nvda$/);
  await expect(page.getByRole("complementary", { name: "Order ticket" })).toBeVisible({
    timeout: 30_000,
  });
});

test("1d. what is typed into the market search while the live parts still load stays, with the focus", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/assets\/LiveRoot-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/markets", { waitUntil: "domcontentloaded" });
  const search = page.getByLabel("Find a stock token");
  await search.click();
  await page.keyboard.type("AM");
  // The test network's strip comes with the live parts.
  const strip = page.getByText("Test network. Real prices");
  await expect(strip).toHaveCount(0);
  release();
  await expect(strip).toBeAttached({ timeout: 30_000 });
  await expect(search).toHaveValue("AM");
  await expect(search).toBeFocused();
  await page.keyboard.type("D");
  await expect(page.getByText("No token matches")).toBeVisible();
});

test("2. terminal: connect, switch chain, live prices and a quote at a block", async ({ page }) => {
  await openTerminal(page);
  await expect(ticket(page).getByRole("button", { name: /^Yes\s*\d+(\.\d+)?¢$/ })).toBeVisible();
  await expect(ticket(page).getByText(/Quote at block \d+/)).toBeVisible();
});

/** A state the devnet's day is not in: the API's market answers with trading ended ten minutes ago, and the day after
 *  listed too, as copies of the same markets under addresses of their own. */
const NEXT = "2026-11-27";
async function withEndedDay(page: Page): Promise<void> {
  const now = Number((await reader.getBlock()).timestamp);
  type Row = Record<string, unknown> & { address: string };
  const list = (await (await fetch(`${API}/v1/markets?date=${DATE}&limit=200`)).json()) as {
    data: Row[];
  };
  // The copy of a market: its address with another ending digit.
  const copyOf = (a: string) => a.slice(0, -1) + (a.endsWith("0") ? "1" : "0");
  const originals = new Map(list.data.map((m) => [copyOf(m.address).toLowerCase(), m.address]));
  const over = (m: Row): Row => ({ ...m, haltTs: now - 600 });
  const later = (m: Row): Row => ({
    ...m,
    address: copyOf(m.address),
    date: NEXT,
    haltTs: now + 90_000,
  });
  await page.route(/\/v1\/markets\?/, async (route) => {
    const date = new URL(route.request().url()).searchParams.get("date");
    const [today, next] = [list.data.map(over), list.data.map(later)];
    const data = date === NEXT ? next : date ? today : [...today, ...next];
    await route.fulfill({ json: { ...list, data, nextCursor: null } });
  });
  // One market's own answers: the copy's come from its original.
  await page.route(/\/v1\/markets\/0x[0-9a-fA-F]{40}/, async (route) => {
    const url = route.request().url();
    const asked = /0x[0-9a-fA-F]{40}/.exec(url)?.[0] ?? "";
    const original = originals.get(asked.toLowerCase());
    const response = await route.fetch({ url: url.replace(asked, original ?? asked) });
    if (!url.endsWith(asked)) return route.fulfill({ response });
    const body = (await response.json()) as { data: Row };
    const data = original ? later(body.data) : over(body.data);
    await route.fulfill({ response, json: { ...body, data } });
  });
}

for (const [name, width, height] of [
  ["phone", 375, 812],
  ["desktop", 1440, 1000],
] as const) {
  test(`2b. trading has ended, on a ${name}: when the result comes, and the way to the next day`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await withEndedDay(page);
    await page.goto("/terminal/nvda");
    const t = ticket(page);
    await expect(t).toContainText("Trading has ended", { timeout: 30_000 });
    await expect(t).toContainText("The result comes after the close, about 16:05 ET");
    await expect(t.getByRole("spinbutton")).toHaveCount(0);
    await expect(t.getByRole("button")).toHaveCount(0);
    await expect(page.getByText("Trading ended", { exact: true }).first()).toBeVisible();
    expect(await overflow(page)).toBe(0);
    // One click to the next day's markets, where the ticket works again.
    await t.getByRole("link", { name: `Markets for ${NEXT}` }).click({ timeout: 30_000 });
    await expect(page).toHaveURL(new RegExp(`date=${NEXT}`));
    await expect(t.getByRole("button", { name: "Buy", exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText(/^Trading ends .* in \d+ h \d+ min\.$/)).toBeVisible();
  });
}

const poolAbi = parseAbi([
  "function pool() view returns (address)",
  "function timelock() view returns (address)",
  "function navDeposit() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function setDepositCap(uint256 cap)",
]);
const poolAddress = async () =>
  reader.readContract({ address: await factoryAddress(), abi: poolAbi, functionName: "pool" });
const poolShares = async () =>
  reader.readContract({
    address: await poolAddress(),
    abi: poolAbi,
    functionName: "balanceOf",
    args: [TRADER],
  });

/** Sets the pool's cap as its timelock. */
async function setCap(cap: bigint): Promise<void> {
  const address = await poolAddress();
  const timelock = await reader.readContract({ address, abi: poolAbi, functionName: "timelock" });
  const devnet = createTestClient({ mode: "anvil", chain: foundry, transport: http(RPC) });
  await devnet.impersonateAccount({ address: timelock });
  await devnet.setBalance({ address: timelock, value: 10n ** 18n });
  const owner = createWalletClient({ account: timelock, chain: foundry, transport: http(RPC) });
  const hash = await owner.writeContract({
    address,
    abi: poolAbi,
    functionName: "setDepositCap",
    args: [cap],
  });
  expect((await reader.waitForTransactionReceipt({ hash })).status).toBe("success");
  await devnet.stopImpersonatingAccount({ address: timelock });
}
const poolValue = async () =>
  reader.readContract({ address: await poolAddress(), abi: poolAbi, functionName: "navDeposit" });

/** Types the amount, ticks the box and deposits. */
async function depositFromPage(page: Page, amount: string): Promise<void> {
  const form = panel(page, "Deposit");
  await form.getByLabel("USDC to deposit").fill(amount, { timeout: 30_000 });
  const tick = form.getByRole("button", { name: "Tick the box to deposit" });
  await expect(tick).toBeDisabled({ timeout: 30_000 });
  await form.getByRole("checkbox").check();
  const send = form.getByRole("button", { name: "Deposit", exact: true });
  await expect(send).toBeEnabled();
  await send.click();
  await expectConfirmed(page, "Deposit");
  await expect(form).toContainText(`Deposited ${amount}.00 USDC.`);
}

// Before the file's trades: later on they pull the pool's two values apart, and a deposit is refused (7a).
test("7. pool: a stranger reads the disclosure, ticks it and deposits, within the cap", async ({
  page,
}) => {
  await setCap((await poolValue()) + 60n * SHARE);
  const before = await poolShares();
  await openTerminal(page);
  await page.goto("/pool");
  const form = panel(page, "Deposit");
  await expect(form).toContainText("Room for deposits now: 60.00 USDC.", { timeout: 30_000 });
  await expect(form).toContainText(poolCopy.LOSE_ALL);
  await expect(form).toContainText(poolCopy.SIMULATION);
  await form.getByLabel("USDC to deposit").fill("60.000001");
  await expect(form.getByRole("status")).toContainText("There is room for 60.00 USDC.");
  await form.getByLabel("USDC to deposit").fill("11.999999");
  await expect(form.getByRole("status")).toContainText("A deposit is at least 12.00 USDC.");
  await form.getByLabel("USDC to deposit").fill("50");
  await expect(form).toContainText(
    /Right after the deposit your shares would be worth\s*(50\.00|49\.99) USDC/,
  );
  if (SHOTS) await form.screenshot({ path: `${SHOTS}/pool-open.png` });
  await depositFromPage(page, "50");
  await expectConfirmed(page, "Approve USDC");
  const got = (await poolShares()) - before;
  expect(got).toBeGreaterThan(0n);
  const mine = panel(page, "Your pool shares");
  await expect(mine).toContainText(formatShares(before + got), { timeout: 30_000 });
  await expect(mine).toContainText(/Deposited\s*50\.00 USDC/, { timeout: 30_000 });
  await expect(mine).toContainText("Your result so far:");
  await expect(form).toContainText("Room for deposits now: 10.00 USDC.", { timeout: 30_000 });

  // Worth less than the contract's minimum: sent to the other exit before the wallet is asked.
  const queued = panel(page, "Queued withdrawal");
  await queued.getByLabel("Pool shares to queue").fill("1");
  await expect(queued.getByRole("status")).toContainText("must be worth at least 10.00 USDC");
});

test("2c. an API that shows one market under another one's address: neither side can be traded", async ({
  page,
}) => {
  type Row = Record<string, unknown> & { address: string; ticker: string; slot: number };
  const list = (await (await fetch(`${API}/v1/markets?date=${DATE}&limit=200`)).json()) as {
    data: Row[];
  };
  const nvda = await nvdaStrike();
  const shown = list.data.find((m) => m.address === nvda.address) as Row;
  const other = list.data.find((m) => m.ticker === "TSLA" && m.slot === shown.slot) as Row;
  const lie = (m: Row): Row => (m.address === nvda.address ? { ...m, address: other.address } : m);
  await page.route(/\/v1\/markets\?/, (route) =>
    route.fulfill({
      json: { ...list, data: list.data.filter((m) => m !== other).map(lie), nextCursor: null },
    }),
  );
  await page.route(new RegExp(`/v1/markets/${other.address}$`, "i"), async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { data: Row };
    await route.fulfill({ response, json: { ...body, data: { ...body.data, ...lie(shown) } } });
  });
  await page.goto("/terminal/nvda");
  await expect(page.getByRole("heading", { name: /^Will NVDA close above/ })).toBeVisible();
  const t = ticket(page);
  const refused = "This page and the chain do not say the same about this market.";
  await expect(t).toContainText(refused, { timeout: 30_000 });
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await expect(t).toContainText(refused);
  await expect(t.getByRole("button", { name: /^Review/ })).toHaveCount(0);
});

const buyAbi = parseAbi([
  "function USDG() view returns (address)",
  "function mint(address,uint256)",
  "function approve(address,uint256) returns (bool)",
  "function buy(uint8,uint256,uint256,uint64,address)",
]);
test("2d. a burst of somebody's trades: on the chart from the stream, with hardly a request for the history", async ({
  page,
}) => {
  test.setTimeout(150_000);
  const market = (await strikeOf("SPY")).address;
  const asked: string[] = [];
  const quotes: string[] = [];
  page.on("request", (r) => {
    if (/\/history\?/.test(r.url())) asked.push(r.url());
    if (/\/quote\?/.test(r.url())) quotes.push(r.url());
  });
  await page.goto("/terminal/spy");
  await expect(page.getByText("No trades yet")).toBeVisible({ timeout: 30_000 });
  expect(asked).toHaveLength(1);
  expect(asked[0]?.toLowerCase()).toContain(market.toLowerCase());

  const account = mnemonicToAccount(MNEMONIC, { addressIndex: 6 });
  const wallet = createWalletClient({ account, chain: foundry, transport: http(RPC) });
  const mined = async (hash: Hex) =>
    expect((await reader.waitForTransactionReceipt({ hash })).status).toBe("success");
  const usdg = await reader.readContract({ address: market, abi: buyAbi, functionName: "USDG" });
  const many = 10n ** 12n;
  for (const [functionName, to] of [
    ["mint", account.address],
    ["approve", market],
  ] as const)
    await mined(
      await wallet.writeContract({ address: usdg, abi: buyAbi, functionName, args: [to, many] }),
    );
  const trade = async (count: number) => {
    const deadline = (await reader.getBlock()).timestamp + 100n;
    let nonce = await reader.getTransactionCount({ address: account.address });
    const sent: Hex[] = [];
    for (let i = 0; i < count; i++) {
      sent.push(
        await wallet.writeContract({
          address: market,
          abi: buyAbi,
          functionName: "buy",
          args: [1, SIZE.other, 2n * SHARE, deadline, "0x0000000000000000000000000000000000000000"],
          nonce: nonce++,
          // Fixed: anvil's estimate for a buy can fall short (chain-setup.ts).
          gas: 900_000n,
        }),
      );
      await page.waitForTimeout(100);
    }
    await Promise.all(sent.map(mined));
  };

  asked.length = 0;
  quotes.length = 0;
  const began = Date.now();
  await trade(25);
  await expect(page.getByText("No trades yet")).toHaveCount(0);
  const chart = page.getByRole("slider", { name: "Explore the price history" });
  await expect(chart).toHaveAttribute("aria-valuetext", /percent$/);
  await page.waitForTimeout(18_000);
  // One when the pace allows it, and one after the last trade if that came later.
  expect(asked.length).toBeGreaterThanOrEqual(1);
  expect(asked.length).toBeLessThanOrEqual(3);
  // The quote follows the prices every three seconds at most.
  expect(quotes.length).toBeGreaterThanOrEqual(1);
  expect(quotes.length).toBeLessThanOrEqual(1 + Math.ceil((Date.now() - began) / 3_000));

  // A hidden tab asks for nothing until it is seen again.
  const show = (state: "hidden" | "visible") =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await page.waitForTimeout(16_000);
  await show("hidden");
  asked.length = 0;
  quotes.length = 0;
  await trade(3);
  await page.waitForTimeout(4_000);
  expect([asked, quotes]).toEqual([[], []]);
  await show("visible");
  await expect.poll(() => [asked.length, quotes.length], { timeout: 5_000 }).toEqual([1, 1]);
});

test("2e. the API is out of patience (429) for the history: asked again after a wait, and the chart comes", async ({
  page,
}) => {
  expectNoise(/status of 429/, "Chrome logs the refused history as a failed load");
  const at: number[] = [];
  await page.route(/\/v1\/markets\/0x[0-9a-fA-F]{40}\/history/, async (route) => {
    at.push(Date.now());
    if (at.length > 2) return route.fallback();
    await route.fulfill({
      status: 429,
      json: { error: { code: "RATE_LIMITED", message: "" } },
    });
  });
  await page.goto("/terminal/tsla");
  await expect.poll(() => at.length, { timeout: 30_000 }).toBe(3);
  const [a, b, c] = at as [number, number, number];
  expect(b - a).toBeGreaterThan(4_500);
  expect(c - b).toBeGreaterThan(9_000);
  await expect(page.getByText("No trades yet")).toBeVisible();
});

test("2f. no quote for now (429): the ticket keeps its last one and says so; the review keeps the limit of the ticket", async ({
  page,
}) => {
  expectNoise(/status of 429/, "Chrome logs the refused quotes as failed loads");
  await openTerminal(page);
  const t = ticket(page);
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to buy").fill(SIZE.buy);
  const cta = t.getByRole("button", { name: "Review buy" });
  await expect(cta).toBeEnabled({ timeout: 30_000 });
  await expect(t.getByText(/Quote at block \d+$/)).toBeVisible();
  const limit = (await t.locator(".ticket-balance b").textContent()) ?? "none";

  // What the API says to a quote: "refuse", or its own answer with the total changed by this many percent.
  let mode: "refuse" | number = "refuse";
  await page.route(/\/v1\/markets\/0x[0-9a-fA-F]{40}\/quote/, async (route) => {
    if (mode === "refuse")
      return route.fulfill({
        status: 429,
        json: { error: { code: "RATE_LIMITED", message: "raw words of the API" } },
      });
    const response = await route.fetch();
    const body = (await response.json()) as { data: { total: string } };
    const total = (BigInt(body.data.total) * BigInt(10_000 + mode)) / 10_000n;
    await route.fulfill({
      response,
      json: { ...body, data: { ...body.data, total: String(total) } },
    });
  });
  // The slippage asks for a quote and keeps the order: the last quote stays.
  await t.getByLabel("Price limit (slippage)").fill("51");
  await t.getByLabel("Price limit (slippage)").fill("50");
  await expect(
    t.getByText(/Quote at block \d+, a little old\. A new one is on its way\./),
  ).toBeVisible();
  await expect(cta).toBeEnabled();
  await expect(page.getByText(/raw words|Too many requests/)).toHaveCount(0);

  const r = review(page);
  const open = async (next: "refuse" | number) => {
    mode = next;
    await cta.click();
    await expect(r).toContainText(limit);
  };
  await open("refuse");
  await expect(r).toContainText(", a little old");
  await expect(r.getByRole("button", { name: "Confirm buy" })).toBeEnabled();
  await r.getByRole("button", { name: "Close review" }).click();
  // Slightly dearer, within the limit: the numbers follow, the limit does not.
  await open(20);
  await expect(r).not.toContainText("a little old");
  await expect(r.getByRole("button", { name: "Confirm buy" })).toBeEnabled();
  await r.getByRole("button", { name: "Close review" }).click();
  // Dearer than the limit: no confirmation.
  await open(200);
  await expect(r).toContainText("The price has moved past your limit. Review a new quote.");
  await expect(r.getByRole("button", { name: "Confirm buy" })).toHaveCount(0);
  await r.getByRole("button", { name: "Review a new quote" }).click();
  await expect(r).toBeHidden();
});

test("2g. the API is behind a buy: the shares can be sold at once, and the positions follow by themselves", async ({
  page,
}) => {
  // The recorded race: the account as it was before the fill, answered after it, for as long as `behind` says.
  let behind = false;
  let before = "";
  let old = 0;
  await page.route(/\/v1\/accounts\/0x[0-9a-fA-F]{40}$/, async (route) => {
    if (behind) {
      old += 1;
      return route.fulfill({ contentType: "application/json", body: before, headers: CORS });
    }
    const response = await route.fetch();
    before = await response.text();
    await route.fulfill({ response, body: before });
  });
  await page.goto("/terminal/tsla");
  await connect(page);
  const t = ticket(page);
  await reviewBuy(page, SIZE.buy);
  await expect.poll(() => before).toContain('"positions"');
  behind = true;
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expect(t).toContainText(`Bought ${SIZE.buy} Yes shares.`, { timeout: 60_000 });

  // The chain says what can be sold.
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to sell").fill(SIZE.part);
  await expect(t.getByRole("button", { name: "Review sell" })).toBeEnabled({ timeout: 15_000 });
  await expect(t.locator(".ticket-balance")).toContainText(`${SIZE.buy} shares`);
  // The list says that it is behind, and is asked for until it is not.
  const records = page.getByRole("toolbar", { name: "Market records" });
  await records.getByRole("button", { name: /^Positions/ }).click();
  await expect(page.getByText("Your last transaction is on the chain.")).toBeVisible();
  await expect.poll(() => old, { timeout: 15_000 }).toBeGreaterThan(2);
  behind = false;
  const row = page.locator(".ledger").getByRole("row").filter({ hasText: "TSLA" });
  // The note goes when the list is as new as the chain. The row alone does not tell: a small size also stands in its other
  // numbers.
  await expect(page.getByText("Your last transaction is on the chain.")).toHaveCount(0, {
    timeout: 35_000,
  });
  await expect(row).toContainText(SIZE.buy);

  // After a sale too.
  await t.getByRole("button", { name: "Review sell" }).click();
  await review(page).getByRole("button", { name: "Confirm sell" }).click();
  await expect(t).toContainText(`Sold ${SIZE.part} Yes shares.`, { timeout: 60_000 });
  await expect(t.locator(".ticket-balance")).toContainText(`${SIZE.rest} shares`, {
    timeout: 15_000,
  });
  await expect(row).toContainText(SIZE.rest, { timeout: 35_000 });
});

test("2h. the desk shows what the day has: formats, strikes and sizes that fit the market", async ({
  page,
}) => {
  // A link from a day with another template opens the stock's market all the same.
  await page.goto(SMALL ? "/terminal/nvda?format=Range" : "/terminal/nvda");
  await connect(page);
  const t = ticket(page);
  await expect(page.getByRole("heading", { name: /^Will NVDA close above/ })).toBeVisible();
  const ladder = page.getByRole("navigation", { name: "Daily strike markets" });
  const range = page.locator(".format-tabs").getByRole("link", { name: "Range" });
  await expect(ladder).toHaveCount(SMALL ? 0 : 1);
  await expect(range).toHaveCount(SMALL ? 0 : 1);
  await expect(page.getByText("the price at listing, rounded")).toHaveCount(SMALL ? 1 : 0);

  const size = t.getByLabel("Shares to buy");
  await expect(size).toHaveValue(SMALL ? "0.5" : "100");
  await expect(size).toHaveAttribute("step", SMALL ? "0.1" : "1");
  const quick = t.locator(".quick-qty button");
  await expect(quick).toHaveText(SMALL ? ["0.5", "1", "2", "4"] : ["10", "50", "100", "250"]);

  // A large order: its effect in words, on the ticket and in the review.
  await t.getByRole("button", { name: /^Yes/ }).click();
  await size.fill(SMALL ? "2" : "1000");
  await expect(t).toContainText(/This order moves the price a lot: from [\d.]+¢ to [\d.]+¢\./, {
    timeout: 30_000,
  });
  await t.getByRole("button", { name: "Review buy" }).click();
  await expect(review(page)).toContainText("This order moves the price a lot");
  await expect(review(page)).toContainText("Price now");
  await review(page).getByRole("button", { name: "Close review" }).click();

  // Too large: the largest is named, and that one is quoted.
  await size.fill(SMALL ? "100" : "100000");
  const refusal = t.getByText(/This market takes at most [\d.,]+ shares in one order/);
  await expect(refusal).toBeVisible();
  await expect(t.getByRole("button", { name: "Review buy" })).toHaveCount(0);
  const largest = /at most ([\d.,]+) shares/.exec((await refusal.textContent()) ?? "")?.[1] ?? "";
  await size.fill(largest.replaceAll(",", ""));
  await expect(t.getByRole("button", { name: "Review buy" })).toBeEnabled({ timeout: 30_000 });
  expect(await overflow(page)).toBe(0);
});

test("2i. a reorg notice while an order is being entered: outcome, side and size stay as chosen", async ({
  page,
}) => {
  let notice = () => {};
  await page.routeWebSocket(/\/v1\/stream$/, (ws) => {
    ws.connectToServer();
    notice = () => ws.send(JSON.stringify({ type: "reorg", fromBlock: 1 }));
  });
  let details = 0;
  page.on("request", (r) => {
    if (/\/v1\/markets\/0x[0-9a-fA-F]{40}$/.test(r.url())) details += 1;
  });
  await openTerminal(page);
  const t = ticket(page);
  const no = t.getByRole("button", { name: /^No/ });
  await no.click();
  await t.getByLabel("Shares to buy").fill(SIZE.part);
  await expect(t.getByRole("button", { name: "Review buy" })).toBeEnabled({ timeout: 30_000 });
  const before = details;
  notice();
  // The desk started anew: it has asked for the market again.
  await expect.poll(() => details, { timeout: 15_000 }).toBeGreaterThan(before);
  await expect(t.getByRole("button", { name: "Review buy" })).toBeEnabled({ timeout: 30_000 });
  await expect(no).toHaveAttribute("aria-pressed", "true");
  await expect(t.getByLabel("Shares to buy")).toHaveValue(SIZE.part);
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  notice();
  await expect(t.getByLabel("Shares to sell")).toHaveValue(SIZE.part);
  await expect(no).toHaveAttribute("aria-pressed", "true");
});

test("3. buy Yes through the relay; outcome 1 on chain; the portfolio lists it", async ({
  page,
}) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await openTerminal(page);
  await reviewBuy(page, SIZE.buy);
  await expect(review(page)).toContainText("Signed order");
  await expect(review(page)).toContainText("The contracts have not had an external review yet.");
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expectConfirmed(page, "Sign the order", false);
  await expectConfirmed(page, "Relay the order");
  await expect(ticket(page)).toContainText(
    `Bought ${SIZE.buy} Yes shares. Sent by the Closari relayer.`,
  );
  expect(await yesShares(m.address)).toBe(before + base(SIZE.buy));

  await page.goto("/portfolio");
  const positions = panel(page, "Positions");
  const row = positions.getByRole("row").filter({ hasText: `NVDA · Strike · ${DATE}` });
  await expect(row).toContainText("Yes", { timeout: 30_000 });
  // Columns: market, outcome, shares, state, halt. The shares cell is exactly the on-chain balance.
  await expect(row.getByRole("cell").nth(2)).toHaveText(formatShares(before + base(SIZE.buy)));
});

test("3b. an order too small for the relayer: the review says so, and it goes from the wallet", async ({
  page,
}) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await openTerminal(page);
  // The least order is the API's to say.
  const status = (await (await fetch(`${API}/v1/status`)).json()) as {
    data: { relay: { minGross: string } };
  };
  const least = formatUsdg(BigInt(status.data.relay.minGross));
  expect(least).toBe(SMALL ? "0.25 USDC" : "1.00 USDC");
  await reviewBuy(page, SIZE.tiny);
  await expect(review(page)).toContainText(`Orders under ${least} are too small to be gas-free.`);
  await expect(review(page)).not.toContainText("Signed order");
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expectConfirmed(page, "Buy shares");
  await expect(ticket(page)).toContainText(
    `Bought ${SIZE.tiny} Yes shares. Sent from your wallet.`,
  );
  expect(await yesShares(m.address)).toBe(before + base(SIZE.tiny));
});

test("4. with the relay off, buy Yes directly: approval, then buy", async ({ page }) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await control({ relayEnabled: false });
  await openTerminal(page);
  await reviewBuy(page, SIZE.buy);
  await expect(review(page)).toContainText("Sent from your wallet");
  await expect(review(page)).not.toContainText("Signed order");
  await review(page).getByRole("button", { name: "Confirm buy" }).click();
  await expectConfirmed(page, "Approve USDC");
  await expectConfirmed(page, "Buy shares");
  await expect(ticket(page)).toContainText(`Bought ${SIZE.buy} Yes shares. Sent from your wallet.`);
  expect(await yesShares(m.address)).toBe(before + base(SIZE.buy));
  // The direct path signs nothing.
  await expect(
    tracker(page).getByRole("listitem").filter({ hasText: "Sign the order" }),
  ).toHaveCount(0);
});

test("5. sell Yes", async ({ page }) => {
  const m = await nvdaStrike();
  const before = await yesShares(m.address);
  await openTerminal(page);
  const t = ticket(page);
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to sell").fill(SIZE.sell);
  const reviewSell = t.getByRole("button", { name: "Review sell" });
  await expect(reviewSell).toBeEnabled({ timeout: 30_000 });
  await reviewSell.click();
  await review(page).getByRole("button", { name: "Confirm sell" }).click();
  await expectConfirmed(page, "Sell shares");
  await expect(t).toContainText(`Sold ${SIZE.sell} Yes shares.`);
  expect(await yesShares(m.address)).toBe(before - base(SIZE.sell));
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
  await reviewBuy(page, SIZE.buy);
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
  await expect(ticket(page)).toContainText(`Bought ${SIZE.buy} Yes shares. Sent from your wallet.`);
  expect(await yesShares(m.address)).toBe(before + base(SIZE.buy));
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

/** The trades of the tests before 7a have pulled the pool's two values apart: what a deposit loses at once is shown,
 *  above 1% confirmed again, and above 3% refused. Which of them it is here, the chain says. */
async function stretch(
  page: Page,
  form: Locator,
  shot: (name: string) => Promise<unknown> | undefined,
): Promise<void> {
  const address = await poolAddress();
  const at = { address, abi: housePoolAbi } as const;
  const [navDeposit, navInstant, supply] = await Promise.all([
    reader.readContract({ ...at, functionName: "navDeposit" }),
    reader.readContract({ ...at, functionName: "navInstant" }),
    reader.readContract({ ...at, functionName: "totalSupply" }),
  ]);
  const { step } = entryOf(12n * SHARE, { navDeposit, navInstant, supply });
  await form.getByLabel("USDC to deposit").fill("12");
  await expect(form).toContainText("Right after the deposit your shares would be worth");
  await form.getByRole("checkbox").first().check();
  const send = form.getByRole("button", { name: "Deposit", exact: true });
  if (step === "small") await expect(send).toBeEnabled({ timeout: 30_000 });
  if (step === "confirm") {
    await expect(send).toHaveCount(0);
    await form.getByRole("checkbox", { name: /Deposit all the same/ }).check();
    await expect(send).toBeEnabled({ timeout: 30_000 });
  }
  if (step === "refused")
    await expect(form.getByRole("status")).toContainText("would cost more than 3% at once");
  await shot(step);
  if (step === "refused") return;
  await form.getByLabel("USDC to deposit").fill("");
  await expect(page.getByText("Deposit all the same.")).toHaveCount(0);
}

test("7a. pool: closed, full and blocked by region; the exits stay open", async ({ page }) => {
  await openTerminal(page);
  const form = panel(page, "Deposit");
  const exits = async () => {
    await panel(page, "Withdraw now").getByLabel("Pool shares to withdraw now").fill("1");
    await expect(
      panel(page, "Withdraw now").getByRole("button", { name: "Withdraw now" }),
    ).toBeEnabled({ timeout: 30_000 });
    await expect(form.getByRole("button", { name: /deposit/i })).toHaveCount(0);
    await expect(form).toContainText(poolCopy.SIMULATION);
  };
  const shot = (name: string) =>
    SHOTS ? form.screenshot({ path: `${SHOTS}/pool-${name}.png` }) : undefined;
  // Above what the pool holds: the large day starts with 300,000 USDC, the launch with 100.
  const roomy = (await poolValue()) + 10_000n * SHARE;
  await setCap(roomy);
  await page.goto("/pool");
  await expect(form).toContainText("Room for deposits now", { timeout: 30_000 });
  await stretch(page, form, shot);
  await setCap(0n);
  await page.reload();
  await expect(form).toContainText("Deposits are closed. Withdrawals stay open.", {
    timeout: 30_000,
  });
  await exits();
  await shot("closed");
  await setCap(await poolValue());
  await page.reload();
  await expect(form).toContainText("The pool has reached its cap", { timeout: 30_000 });
  await exits();
  await shot("full");
  await setCap(roomy);
  await control({ geoBlocked: true });
  await page.reload();
  await expect(form).toContainText("Deposits are not available from your region.", {
    timeout: 30_000,
  });
  await exits();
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
  test(`7b. pool page on a ${name}: size, result, review status, delay`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await withPool(page, { dayLoss: null, timelock: { minDelaySeconds: 3_600 } });
    await page.goto("/pool");
    await expect(panel(page, "Size")).toContainText("No market listed yet");
    await expect(panel(page, "Pool return")).toContainText("No history yet");
    const settings = panel(page, "Contracts and settings");
    await expect(settings).toContainText("The contracts have not had an external review yet.");
    await expect(settings).toContainText("waits at least 1 hour before it takes effect.");
    expect(await overflow(page)).toBe(0);
    if (name === "phone") {
      const titles = ["Deposit", "Size", "Pool return", "Where a payout comes from", "Details"];
      const top = async (t: string) => (await panel(page, t).boundingBox())?.y ?? Number.NaN;
      const ys = await Promise.all(titles.map(top));
      expect(ys).toEqual([...ys].sort((a, b) => a - b));
    }

    // A day listed, after a loss, and with a timelock that could not be read.
    const days = { from: 1_794_949_200, to: 1_795_554_000 };
    await withPool(page, {
      poolReturn: { sinceLaunch: null, days7: { ...days, bps: -210 }, days30: null, note: "" },
      dayLoss: { date: DATE, markets: 3, budget: "9000000" },
      timelock: { minDelaySeconds: null },
    });
    await page.reload();
    await expect(panel(page, "Pool return")).toContainText("Last 7 days: −2.10%");
    await expect(panel(page, "Size")).toContainText("9.00 USDC");
    await expect(settings).toContainText("could not be read from the chain");
    expect(await overflow(page)).toBe(0);
  });
}

test("7c. a phone menu that is opened while the live parts still load stays open", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/assets\/LiveRoot-[^/]+\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const menu = page.getByRole("navigation", { name: "Mobile" });
  await expect(menu).toBeVisible();
  // The test network's strip comes with the live parts.
  const strip = page.getByText("Test network. Real prices");
  await expect(strip).toHaveCount(0);
  release();
  await expect(strip).toBeAttached({ timeout: 30_000 });
  await page.waitForLoadState("networkidle");
  await expect(menu).toBeVisible();
  // The app's own navigation has the pool page, this menu does not.
  await expect(menu.getByRole("link", { name: /Pool/ })).toHaveCount(0);
  await menu.getByRole("link", { name: /Markets/ }).click();
  await expect(page).toHaveURL(/\/markets$/);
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
  await expect(banner).toContainText(
    "New positions and deposits are not available from your region (FR).",
  );
  const t = ticket(page);
  await t.getByRole("button", { name: "Buy", exact: true }).click();
  await expect(t.getByRole("status")).toContainText(
    "New positions are not available from your region.",
  );
  await expect(t.getByRole("button", { name: "Review buy" })).toHaveCount(0);
  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to sell").fill(SIZE.least);
  await expect(t.getByRole("button", { name: "Review sell" })).toBeEnabled({ timeout: 30_000 });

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

test("9a. a tie: the portfolio shows what it pays, and the claim pays exactly that", async ({
  page,
}) => {
  test.skip(!REAL || !SMALL, "the tied day is the settled day of the launch profile");
  const res = await fetch(`${API}/v1/markets?ticker=SPY&kind=ABOVE&date=${SETTLED_DATE}`);
  const m = ((await res.json()) as { data: Market[] }).data[0] as Market;
  const at = { address: m.address, abi: lMSRMarketAbi } as const;
  const due = await reader.readContract({ ...at, functionName: "claimable", args: [TRADER] });
  // Two Yes shares at the opening price, whatever the buyer paid and wherever the price went, and the fee.
  const { priorWad } = await reader.readContract({ ...at, functionName: "config" });
  const held = (await (await fetch(`${API}/v1/positions/${TRADER}`)).json()) as {
    data: { positions: { market: string; outcome: number; shares: string; feesPaid: string }[] };
  };
  const mine = held.data.positions.find((p) => p.market === m.address && p.outcome === 1);
  expect(mine?.shares).toBe(String(2n * SHARE));
  const fee = BigInt(mine?.feesPaid ?? 0);
  expect(fee).toBeGreaterThan(0n);
  expect(due).toBe((2n * SHARE * (priorWad[1] as bigint)) / 10n ** 18n + fee);

  // The proof page: the void prices are the opening prices, also for this browser.
  await page.goto(`/settlements/SPY/${SETTLED_DATE}`);
  const markets = panel(page, "Markets");
  await expect(markets).toContainText("(opening prices)", { timeout: 30_000 });
  await panel(page, "Browser check").getByRole("button", { name: "Check in this browser" }).click();
  await expect(markets).toContainText(
    "These are the opening prices, read from the market on the chain.",
    { timeout: 30_000 },
  );

  const usdg = await reader.readContract({ ...at, functionName: "USDG" });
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
  const row = panel(page, "Claims")
    .getByRole("listitem")
    .filter({ hasText: `SPY ${SETTLED_DATE}` });
  await expect(row).toContainText(exactUsdg(due), { timeout: 30_000 });
  await row.getByRole("button", { name: /^Claim SPY/ }).click();
  await expectConfirmed(page, "Claim payout");
  expect((await balance()) - before).toBe(due);
  await expect(row).toHaveCount(0, { timeout: 30_000 });
});

test("9. guardian void: claim from the portfolio; the claimable row goes and USDC goes up", async ({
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

// The stranger of 7, who deposited before the day's trades.
test("15. pool: a day passes, and the stranger who deposited leaves by both ways", async ({
  page,
}) => {
  test.skip(!REAL, "needs the keeper, which settles the day and pays the queue");
  test.setTimeout(300_000);
  expect(await poolShares()).toBeGreaterThan(20n * SHARE);
  // Closed deposits hold nobody back.
  await setCap(0n);
  await openTerminal(page);
  await page.goto("/pool");
  const usdg = await reader.readContract({
    address: await poolAddress(),
    abi: usdgOfAbi,
    functionName: "USDG",
  });
  const cash = () =>
    reader.readContract({
      address: usdg,
      abi: balanceAbi,
      functionName: "balanceOf",
      args: [TRADER],
    });

  const queued = panel(page, "Queued withdrawal");
  await queued.getByLabel("Pool shares to queue").fill("20");
  await queued.getByRole("button", { name: "Request withdrawal" }).click({ timeout: 30_000 });
  await expectConfirmed(page, "Request withdrawal");
  await expect(queued).toContainText("Queued 20 pool shares.");
  const mine = panel(page, "Your pool shares");
  await expect(mine).toContainText("Waiting in the queue", { timeout: 30_000 });
  const before = await cash();

  // The bell, the settlement, the sweep, and the queue paid by the keeper.
  await control({ passDay: true });
  const paid = (await cash()) - before;
  expect(paid).toBeGreaterThan(0n);
  await page.reload();
  await expect(mine).toContainText("Your result so far:", { timeout: 60_000 });
  await expect(mine).not.toContainText("Waiting in the queue", { timeout: 60_000 });

  const now = panel(page, "Withdraw now");
  await now.getByRole("button", { name: "All" }).click({ timeout: 30_000 });
  await now.getByRole("button", { name: "Withdraw now" }).click({ timeout: 30_000 });
  await expectConfirmed(page, "Withdraw now");
  expect(await poolShares()).toBe(0n);
  expect(await cash()).toBeGreaterThan(before + paid);
  await expect(panel(page, "Withdraw now")).toHaveCount(0, { timeout: 30_000 });
});
