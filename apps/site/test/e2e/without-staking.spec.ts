// The launch before $CLSR: the factory names a staking address that has no contract. Everything but staking has to work.
// Runs last on the smoke's stack, takes the staking contract's code away before the page loads, and puts it back.
import { housePoolAbi, lMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { expect, type Page, test } from "@playwright/test";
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
import { base, SIZE, SMALL } from "./template.ts";
import { installWallet } from "./wallet-shim.ts";

const RPC = "http://127.0.0.1:18701";
const API = "http://127.0.0.1:18702";
const GATEWAY = "http://127.0.0.1:18707/rpc";
const CORS = { "access-control-allow-origin": "*" };
const DATE = "2026-11-25";
// anvil's public test mnemonic: account 0 may mint the test USDG, 2 is the guardian, and 7 is new to this chain.
const MNEMONIC = "test test test test test test test test test test test junk";
const at = (addressIndex: number) => mnemonicToAccount(MNEMONIC, { addressIndex });
const [MINTER, GUARDIAN, VISITOR] = [at(0), at(2), at(7)];
const USDG = 1_000_000n;

const transport = http(RPC);
const reader = createPublicClient({ chain: foundry, transport, cacheTime: 0 });
const devnet = createTestClient({ mode: "anvil", chain: foundry, transport });
const tokenAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function balanceOf(address) view returns (uint256)",
]);

const panel = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
async function confirmed(page: Page, label: string, mined = true): Promise<void> {
  const row = panel(page, "Transactions").getByRole("listitem").filter({ hasText: label }).last();
  await expect(row).toContainText(mined ? /Confirmed in block \d+/ : /Confirmed$/, {
    timeout: 30_000,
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
const done = async (hash: Hex) =>
  expect((await reader.waitForTransactionReceipt({ hash })).status).toBe("success");

let c: { market: Address; factory: Address; pool: Address; staking: Address; usdg: Address };
let code: Hex | undefined;

test.beforeAll(async () => {
  const res = await fetch(`${API}/v1/markets?ticker=TSLA&kind=ABOVE&date=${DATE}`);
  const list = ((await res.json()) as { data: { address: Address; edges8: string[] }[] }).data;
  list.sort((a, b) => Number(BigInt(a.edges8[0] ?? 0) - BigInt(b.edges8[0] ?? 0)));
  // The market that the terminal opens: the launch's one, or the fourth of six strikes.
  const market = list[SMALL ? 0 : 3]?.address as Address;
  const factory = await reader.readContract({
    address: market,
    abi: lMSRMarketAbi,
    functionName: "factory",
  });
  const of = (functionName: "pool" | "staking") =>
    reader.readContract({ address: factory, abi: marketFactoryAbi, functionName });
  const [pool, staking] = await Promise.all([of("pool"), of("staking")]);
  const usdg = await reader.readContract({
    address: pool,
    abi: housePoolAbi,
    functionName: "USDG",
  });
  c = { market, factory, pool, staking, usdg };
  const minter = createWalletClient({ account: MINTER, chain: foundry, transport });
  await done(
    await minter.writeContract({
      ...{ address: usdg, abi: tokenAbi, functionName: "mint" },
      args: [VISITOR.address, 1_000n * USDG],
    }),
  );
  // Deposits by strangers are closed after a deploy, until the timelock sets a cap.
  const timelock = await reader.readContract({
    address: pool,
    abi: housePoolAbi,
    functionName: "timelock",
  });
  await devnet.impersonateAccount({ address: timelock });
  await devnet.setBalance({ address: timelock, value: 10n ** 18n });
  const owner = createWalletClient({ account: timelock, chain: foundry, transport });
  const value = await reader.readContract({
    address: pool,
    abi: housePoolAbi,
    functionName: "navDeposit",
  });
  await done(
    await owner.writeContract({
      ...{ address: pool, abi: housePoolAbi, functionName: "setDepositCap" },
      args: [value + 1_000n * USDG],
    }),
  );
  await devnet.stopImpersonatingAccount({ address: timelock });

  code = await reader.getCode({ address: staking });
  expect(code).toBeDefined();
  await devnet.setCode({ address: staking, bytecode: "0x" });
  expect(await reader.getCode({ address: staking })).toBeUndefined();
  await control({ geoBlocked: false, relayEnabled: true, relayRefuse: null });
});
test.afterAll(async () => {
  if (code) await devnet.setCode({ address: c.staking, bytecode: code });
});

const shares = () =>
  reader.readContract({
    address: c.market,
    abi: lMSRMarketAbi,
    functionName: "shares",
    args: [VISITOR.address, 1],
  });
const poolShares = () =>
  reader.readContract({
    address: c.pool,
    abi: housePoolAbi,
    functionName: "balanceOf",
    args: [VISITOR.address],
  });
const money = () =>
  reader.readContract({
    address: c.usdg,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [VISITOR.address],
  });

test("no staking contract: buy, sell, claim, deposit and withdraw work, and staking says that it is not open", async ({
  page,
}) => {
  test.skip(
    process.env.CLOSARI_E2E_STACK === "real",
    "the real stack has ended its day, and its API starts with staking in place",
  );
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on("console", (m) => {
    // The specs before this one have used the visitor's budget at the gateway, and this one visits six pages in half a
    // minute: the gateway puts some reads off (429), and the site asks again. Every step below still has to succeed.
    const isPutOff = /status of 429/.test(m.text()) && m.location().url === GATEWAY;
    if (m.type() === "error" && !isPutOff) errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await installWallet(page, { rpc: RPC, account: VISITOR.address, startChainId: 1 });

  const ticket = page.getByRole("complementary", { name: "Order ticket" });
  const review = page.getByRole("dialog", { name: /^(Buy|Sell) [\d.,]+ shares$/ });
  const order = async (side: "Buy" | "Sell", size: string, confirm: string) => {
    await ticket.getByRole("button", { name: side, exact: true }).click();
    await ticket.getByRole("button", { name: /^Yes/ }).click();
    await ticket.getByLabel(`Shares to ${side.toLowerCase()}`).fill(size);
    const button = ticket.getByRole("button", { name: `Review ${side.toLowerCase()}` });
    await expect(button).toBeEnabled({ timeout: 30_000 });
    await button.click();
    await review.getByRole("button", { name: confirm }).click();
  };

  await test.step("a gasless order through the relay", async () => {
    await page.goto("/terminal/tsla");
    await page.getByRole("button", { name: "Connect wallet" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Connect wallet" });
    await dialog.getByRole("button", { name: "Test wallet" }).click();
    await page.getByRole("button", { name: "Switch to Closari test network" }).first().click();
    await order("Buy", SIZE.buy, "Confirm buy");
    await confirmed(page, "Sign the order", false);
    await expect(ticket).toContainText(`Bought ${SIZE.buy} Yes shares.`, { timeout: 30_000 });
    expect(await shares()).toBe(base(SIZE.buy));
  });

  await test.step("an order from the wallet, with its approval", async () => {
    await control({ relayEnabled: false });
    await page.reload();
    await order("Buy", SIZE.buy, "Confirm buy");
    await confirmed(page, "Approve USDC");
    await confirmed(page, "Buy shares");
    expect(await shares()).toBe(2n * base(SIZE.buy));
    await control({ relayEnabled: true });
  });

  await test.step("a sale", async () => {
    await order("Sell", SIZE.part, "Confirm sell");
    await confirmed(page, "Sell shares");
    expect(await shares()).toBe(2n * base(SIZE.buy) - base(SIZE.part));
  });

  await test.step("a deposit into the pool, and both ways out", async () => {
    await page.goto("/pool");
    const form = panel(page, "Deposit");
    await form.getByLabel("USDC to deposit").fill("40", { timeout: 30_000 });
    await form.getByRole("checkbox").first().check();
    // The trades so far can have stretched the price: up to 3% is agreed to.
    const again = form.getByRole("checkbox", { name: /Deposit all the same/ });
    if (await again.isVisible()) await again.check();
    await form.getByRole("button", { name: "Deposit", exact: true }).click();
    await confirmed(page, "Deposit");
    expect(await poolShares()).toBeGreaterThan(0n);

    const queued = panel(page, "Queued withdrawal");
    await queued.getByLabel("Pool shares to queue").fill("20", { timeout: 30_000 });
    // The balance cannot be read for a while after the request: the page must not offer the old one.
    let isPutOff = true;
    await page.route(GATEWAY, async (route) => {
      const reads = route.request().postData()?.includes("70a08231"); // balanceOf(address)
      if (isPutOff && reads) await route.fulfill({ status: 429, headers: CORS, body: "" });
      else await route.continue();
    });
    await queued.getByRole("button", { name: "Request withdrawal" }).click({ timeout: 30_000 });
    await confirmed(page, "Request withdrawal");
    const now = panel(page, "Withdraw now");
    const everything = now.getByRole("button", { name: "All" });
    await expect(now).toBeVisible();
    await expect(everything).toHaveCount(0);
    await now.getByLabel("Pool shares to withdraw now").fill("1");
    await expect(now.getByRole("status")).toContainText("Reading your pool shares");
    isPutOff = false;
    const before = await money();
    await everything.click({ timeout: 40_000 });
    await now.getByRole("button", { name: "Withdraw now" }).click({ timeout: 30_000 });
    await confirmed(page, "Withdraw now");
    expect(await poolShares()).toBe(0n);
    expect(await money()).toBeGreaterThan(before);
  });

  await test.step("a claim from the portfolio", async () => {
    const guardian = createWalletClient({ account: GUARDIAN, chain: foundry, transport });
    await done(
      await guardian.writeContract({
        ...{ address: c.factory, abi: marketFactoryAbi, functionName: "guardianVoid" },
        args: [c.market, keccak256(toBytes("without staking"))],
      }),
    );
    const before = await money();
    // The contracts' addresses come late, as from a public node that puts reads off, and the account's claims are there before
    // them. A click may not be lost to that: the button waits until it can send.
    let isLate = true;
    await page.route(GATEWAY, async (route) => {
      const asks = route.request().postData()?.includes("16f0115b"); // pool() on the factory
      if (isLate && asks) await route.fulfill({ status: 429, headers: CORS, body: "" });
      else await route.continue();
    });
    await page.goto("/portfolio");
    const claims = panel(page, "Claims");
    await expect(claims).toContainText(`TSLA ${DATE}`, { timeout: 30_000 });
    const click = claims
      .getByRole("button", { name: `Claim TSLA ${DATE}` })
      .click({ timeout: 45_000 });
    await page.waitForTimeout(1_500);
    isLate = false;
    await click;
    await confirmed(page, "Claim payout");
    expect(await money()).toBeGreaterThan(before);
  });

  await test.step("the staking page offers nothing, and the recovery page renders", async () => {
    await page.goto("/staking");
    const main = page.getByRole("main");
    await expect(main).toContainText("Staking is not open yet.", { timeout: 30_000 });
    await expect(main.getByRole("textbox")).toHaveCount(0);
    await expect(main.getByRole("button", { name: /stake|key/i })).toHaveCount(0);
    await page.goto("/recovery");
    await expect(
      page.getByRole("heading", { level: 1, name: "Keep access to your funds" }),
    ).toBeVisible();
  });

  await test.step("when staking appears, a reload is enough", async () => {
    await page.goto("/staking");
    await expect(page.getByRole("main")).toContainText("Staking is not open yet.");
    await devnet.setCode({ address: c.staking, bytecode: code as Hex });
    await page.reload();
    await expect(panel(page, "Discount tiers")).toContainText("Tier 1", { timeout: 30_000 });
    await expect(panel(page, "Stake").getByLabel("CLSR to stake")).toBeVisible();
  });

  expect(errors).toEqual([]);
  expect(
    await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []),
  ).toEqual([]);
});
