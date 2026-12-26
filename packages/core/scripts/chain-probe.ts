// Live checks of Base (8453) that the contracts and the deploy rely on, without a manifest: launch:outside checks more, for one.
// Exits 1 on any failure.
//
// Usage: [RPC_8453=<url>] bun run --cwd packages/core probe     (without it: Base's public node)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, createPublicClient, type Hex, http, keccak256, parseAbi } from "viem";
import { BASE, COIN } from "../src/chain.ts";
import { hideUrl, safeErrorText } from "./safe-error.ts";

const RPC = process.env.RPC_8453 || BASE.publicRpcUrl;
hideUrl(RPC);
const client = createPublicClient({ transport: http(RPC, { retryCount: 5, retryDelay: 500 }) });
const CONFIG = join(import.meta.dir, "..", "..", "..", "contracts", "config");
const json = (name: string) => JSON.parse(readFileSync(join(CONFIG, name), "utf8"));

/** The code that the deploy script asks for before it builds on these contracts (M8 spec §8.2). */
type Pin = { address: Address; codeHash: Hex };
type Pins = { addresses: Address[]; codeHashes: Hex[] };
const pins = json("chain.8453.json") as {
  usdg: Pin & { implementation: Address };
  permit2: Pin;
  oracleRegistry: Pin;
  b20Factory: Address;
  stockToken: Pin;
  safe: Record<"factories" | "implementations" | "fallbackHandlers" | "l2Setups", Pins>;
};
/** Every stock that is known: the launch's and the ones that join later. */
const { assets } = json("assets.8453.json") as { assets: Record<string, { token: Address }> };
const each = (name: string, { addresses, codeHashes }: Pins): [string, Address, Hex][] =>
  addresses.map((address, i) => [`${name} ${address}`, address, codeHashes[i] as Hex]);
const pinned: [string, Address, Hex][] = [
  ["USDC", pins.usdg.address, pins.usdg.codeHash],
  ["Permit2", pins.permit2.address, pins.permit2.codeHash],
  ["Coinbase's oracle registry", pins.oracleRegistry.address, pins.oracleRegistry.codeHash],
  ...each("Safe factory", pins.safe.factories),
  ...each("Safe implementation", pins.safe.implementations),
  ...each("Safe fallback handler", pins.safe.fallbackHandlers),
  ...each("Safe setup code", pins.safe.l2Setups),
  // One byte, the same for every B20 token, a stranger's as well: the factory's answers below say more.
  ...Object.entries(assets).map(([ticker, { token }]): [string, Address, Hex] => [
    `${ticker}'s token`,
    token,
    pins.stockToken.codeHash,
  ]),
];

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

// PUSH1 1, PUSH0, TSTORE, PUSH0, TLOAD, PUSH0, MSTORE, PUSH1 0x20, PUSH0, PUSH1 0x20, MCOPY, PUSH1 0x20, PUSH1 0x20, RETURN
const CANCUN_PROBE = "0x60015f5d5f5c5f5260205f60205e60206020f3";
/** USDC's proxy keeps its implementation here: keccak256("org.zeppelinos.proxy.implementation"). */
const COIN_IMPLEMENTATION = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
/** Under the prefix of the B20 tokens, where nobody has made one. */
const NOT_MADE = "0xb200000000000000000000000000000000001234";
const coinAbi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
]);
const factoryAbi = parseAbi(["function isB20Initialized(address token) view returns (bool)"]);
const registryAbi = parseAbi([
  "function getOracleParams(address token) view returns (uint256 multiplier, bool paused)",
]);
const tokenAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);

async function coin(): Promise<void> {
  const at = { address: pins.usdg.address, abi: coinAbi } as const;
  const symbol = await client.readContract({ ...at, functionName: "symbol" });
  const decimals = await client.readContract({ ...at, functionName: "decimals" });
  check(symbol === COIN.symbol && decimals === COIN.decimals, `${symbol} has ${decimals} decimals`);
  const domain = await client.readContract({ ...at, functionName: "DOMAIN_SEPARATOR" });
  check(domain === COIN.domainSeparator, "USDC's signature domain is the one that core signs for");
  const word = await client.getStorageAt({ address: at.address, slot: COIN_IMPLEMENTATION });
  const now = `0x${(word ?? "").slice(-40)}`;
  // Circle may change it at any time, so it is told and is no failure.
  if (now.toLowerCase() !== pins.usdg.implementation.toLowerCase())
    console.log(
      `::warning::the code behind USDC is at ${now}, and ${pins.usdg.implementation} was recorded`,
    );
}

async function stocks(): Promise<void> {
  const known = (token: Address) =>
    client.readContract({
      ...{ address: pins.b20Factory, abi: factoryAbi, functionName: "isB20Initialized" },
      args: [token],
    });
  // It has no code, so its answers are the only proof of it. One that said yes to everything would prove nothing.
  for (const [what, address] of [
    ["USDC", pins.usdg.address],
    ["an address where no token was made", NOT_MADE],
  ] as const)
    check(!(await known(address)), `the B20 factory does not know ${what}`);
  for (const [ticker, { token }] of Object.entries(assets)) {
    check(await known(token), `the B20 factory knows ${ticker}'s token`);
    const own = await client.readContract({
      ...{ address: token, abi: tokenAbi, functionName: "uiMultiplier" },
    });
    const [multiplier, paused] = await client.readContract({
      ...{ address: pins.oracleRegistry.address, abi: registryAbi },
      ...{ functionName: "getOracleParams", args: [token] },
    });
    check(own > 0n && multiplier === own, `the registry has ${ticker}'s multiplier, ${own}`);
    // Coinbase pauses a price around a split: a day of its own, no fault of the chain.
    if (paused) console.log(`::warning::Coinbase has paused ${ticker}'s price`);
  }
}

async function probe(): Promise<void> {
  const chainId = await client.getChainId();
  check(chainId === BASE.id, `chain id is ${BASE.id} (got ${chainId})`);
  if (chainId !== BASE.id) return; // every other answer would be another chain's
  const ran = (await client.request({
    method: "eth_call",
    params: [{ data: CANCUN_PROBE }, "latest"],
  })) as Hex;
  check(BigInt(ran) === 1n, "PUSH0 / TSTORE / TLOAD / MCOPY execute");
  const present: Record<string, Address> = {
    Multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
    Create2Deployer: "0x4e59b44847b379578588920ca78fbf26c0b4956c",
  };
  for (const [name, address] of Object.entries(present)) {
    const code = await client.getCode({ address });
    check(!!code && code !== "0x", `${name} has code at ${address}`);
  }
  for (const [name, address, codeHash] of pinned) {
    const hash = keccak256((await client.getCode({ address })) ?? "0x");
    check(hash === codeHash, `${name} has the pinned code hash (got ${hash})`);
  }
  await coin();
  await stocks();
}

try {
  await probe();
} catch (e) {
  // Never the message or the cause: viem errors carry the RPC URL, which may hold an API key.
  console.error(`chain probe failed: ${safeErrorText(e)}`);
  process.exit(1);
}
if (failures.length) process.exit(1);
