// A stranger on the public test network, from an empty wallet to a position and pool shares: the live build, the
// test network's gateway in front of anvil, and a wallet that signs with a fresh key and sends through the gateway,
// as a real one does. Runs after smoke.spec.ts on the same stack; nothing here depends on it.
import { expect, type Page, test } from "@playwright/test";
import { type Address, createPublicClient, http, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { installWallet } from "./wallet-shim.ts";

const RPC = "http://127.0.0.1:18707/rpc";
const API = "http://127.0.0.1:18702";
const SHARE = 1_000_000n;
const visitor = privateKeyToAccount(generatePrivateKey());
const chain = createPublicClient({ chain: foundry, transport: http(RPC), cacheTime: 0 });
const abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function shares(address account, uint8 outcome) view returns (uint256)",
  "function factory() view returns (address)",
  "function pool() view returns (address)",
]);

const testPanel = (page: Page) => page.getByRole("region", { name: "Test network", exact: true });
const ticket = (page: Page) => page.getByRole("complementary", { name: "Order ticket" });
const strip = (page: Page) =>
  page.getByText("Test network. Real prices, test money, no real value.");

async function confirmed(page: Page, label: string): Promise<void> {
  const row = page
    .getByRole("region", { name: "Transactions" })
    .getByRole("listitem")
    .filter({ hasText: label })
    .last();
  await expect(row).toContainText(/Confirmed in block \d+/, { timeout: 30_000 });
}

test("a stranger adds the network, gets test money, trades, sells and deposits", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  const added: unknown[] = [];
  await installWallet(page, {
    rpc: RPC,
    account: visitor.address,
    startChainId: 1,
    signer: visitor,
    added,
  });
  // Every transaction from the wallet, none through the relay.
  const relay = await fetch(`${API}/__control`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ geoBlocked: false, relayEnabled: false, relayRefuse: null }),
  });
  expect(relay.ok).toBe(true);

  await page.goto("/");
  await expect(strip(page)).toBeVisible();

  await page.goto("/terminal/tsla");
  await expect(strip(page)).toBeVisible();
  await testPanel(page).getByRole("button", { name: "Connect a wallet" }).click();
  await page
    .getByRole("dialog", { name: "Connect wallet" })
    .getByRole("button", { name: "Test wallet" })
    .click();
  await testPanel(page).getByRole("button", { name: "Add the test network" }).click();
  await expect(testPanel(page)).toContainText("The test network is in your wallet.");
  expect(added).toEqual([
    {
      chainId: "0x7a69",
      chainName: "Closari test network",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: [RPC],
    },
  ]);

  expect(await chain.getBalance({ address: visitor.address })).toBe(0n);
  const get = testPanel(page).getByRole("button", { name: "Get test money" });
  await get.click();
  await expect(testPanel(page)).toContainText("You got 0.05 test ETH and 1,000 test USDG.", {
    timeout: 30_000,
  });
  expect(await chain.getBalance({ address: visitor.address })).toBe(50_000_000_000_000_000n);
  await get.click();
  await expect(testPanel(page)).toContainText("already got test money today");

  const t = ticket(page);
  await t.getByRole("button", { name: "Buy", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to buy").fill("10");
  const buy = t.getByRole("button", { name: "Review buy" });
  await expect(buy).toBeEnabled({ timeout: 30_000 });
  await buy.click();
  const review = page.getByRole("dialog", { name: /^(Buy|Sell) \d+ shares$/ });
  await review.getByRole("button", { name: "Confirm buy" }).click();
  await confirmed(page, "Approve USDG");
  await confirmed(page, "Buy shares");
  await expect(t).toContainText("Bought 10 Yes shares.");

  await t.getByRole("button", { name: "Sell", exact: true }).click();
  await t.getByRole("button", { name: /^Yes/ }).click();
  await t.getByLabel("Shares to sell").fill("4");
  const sell = t.getByRole("button", { name: "Review sell" });
  await expect(sell).toBeEnabled({ timeout: 30_000 });
  await sell.click();
  await review.getByRole("button", { name: "Confirm sell" }).click();
  await confirmed(page, "Sell shares");
  await expect(t).toContainText("Sold 4 Yes shares.");

  await page.goto("/portfolio");
  await expect(strip(page)).toBeVisible();
  await expect(testPanel(page).getByRole("button", { name: "Get test money" })).toBeVisible();

  await page.goto("/pool");
  await expect(strip(page)).toBeVisible();
  await expect(testPanel(page).getByRole("button", { name: "Get test money" })).toBeVisible();
  const deposit = page.getByRole("region", { name: "Deposit", exact: true });
  await deposit.getByLabel("USDG to deposit").fill("100");
  await deposit.getByRole("button", { name: "Deposit", exact: true }).click();
  await confirmed(page, "Deposit");
  await expect(deposit).toContainText(/Deposited 100(\.0+)? USDG/);

  // The chain agrees: 6 shares of one TSLA market, and pool shares.
  const listed = (await (await fetch(`${API}/v1/markets?ticker=TSLA`)).json()) as {
    data: { address: Address }[];
  };
  const held = await Promise.all(
    listed.data.map((m) =>
      chain.readContract({
        address: m.address,
        abi,
        functionName: "shares",
        args: [visitor.address, 1],
      }),
    ),
  );
  expect(held.filter((x) => x > 0n)).toEqual([6n * SHARE]);
  const factory = await chain.readContract({
    address: listed.data[0]?.address as Address,
    abi,
    functionName: "factory",
  });
  const pool = await chain.readContract({ address: factory, abi, functionName: "pool" });
  expect(
    await chain.readContract({
      address: pool,
      abi,
      functionName: "balanceOf",
      args: [visitor.address],
    }),
  ).toBeGreaterThan(0n);

  // The second faucet request is answered with status 429, which a browser logs as an error.
  expect(errors.filter((e) => !/status of 429/.test(e))).toEqual([]);
  expect(
    await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []),
  ).toEqual([]);
});
