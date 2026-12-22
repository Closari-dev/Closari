// One trading day of the test network on real prices: a second anvil stands in for chain 4663 and its Chainlink feeds,
// the price mirror copies its rounds, and the keeper lists and settles with MOCK_ROUNDS=false, as it will on the real
// chain. The mirror is away over the bell and catches up; at the end the source goes silent.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  exchangeCalendarAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlement,
  settlementOracleAbi,
} from "@closari/core";
import { createKeeper, type Keeper } from "@closari/keeper";
import {
  type Chain,
  deployLocal,
  feedOf,
  keyOf,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
import { type Contracts, discoverContracts } from "@closari/service";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  parseAbi,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadMirrorConfig } from "../../src/mirror/config.ts";
import type { PriceMirror } from "../../src/mirror/mirror.ts";
import { openMirror, sourceClient } from "../../src/mirror/open.ts";

const LOCAL_PORT = Number(process.env.TESTNET_E2E_RPC_PORT ?? 18_608) + 64;
const SOURCE_PORT = LOCAL_PORT + 1;
const SOURCE_URL = `http://127.0.0.1:${SOURCE_PORT}`;
/** Wed 2026-11-25 07:00 ET. */
const T0 = 1_795_608_000;
const DAY = 20_782;
const OUT = join(import.meta.dir, "..", "..", "..", "..", "contracts", "out");
const feedAbi = parseAbi([
  "constructor(uint8 decimals_, string description_)",
  "function push(int256 answer, uint256 updatedAt) returns (uint80 roundId)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function getRoundData(uint80 roundId) view returns (uint80, int256, uint256, uint256, uint80)",
]);
const usd = (n: number) => BigInt(Math.round(n * 100)) * 1_000_000n;

let local: Chain;
let source: { stop(): Promise<void> };
let c: Contracts;
let tokens: Record<string, Address>;
let mocks: Record<string, Address>;
const real: Record<string, Address> = {};
let mirror: PriceMirror;
let keeper: Keeper;
let clock = 1_000_000;
const alerts: string[] = [];
const keeperLines: string[] = [];

const at4663 = defineChain({
  id: 4663,
  name: "stand-in",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [SOURCE_URL] } },
});
const owner = createWalletClient({
  account: privateKeyToAccount(keyOf(0)),
  chain: at4663,
  transport: http(SOURCE_URL),
});
const sourceReader = createPublicClient({
  chain: at4663,
  transport: http(SOURCE_URL),
  pollingInterval: 50,
});

async function startSource(): Promise<{ stop(): Promise<void> }> {
  const p = Bun.spawn(["anvil", "--port", String(SOURCE_PORT), "--chain-id", "4663", "--silent"], {
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let i = 0; ; i++) {
    const up = await sourceReader.getChainId().catch(() => 0);
    if (up === 4663) break;
    if (i > 100) throw new Error("the stand-in for chain 4663 did not start");
    await Bun.sleep(100);
  }
  return {
    stop: async () => {
      p.kill();
      await p.exited;
    },
  };
}
async function realFeed(ticker: string): Promise<Address> {
  const artifact = JSON.parse(
    readFileSync(join(OUT, "MockProxy.sol", "MockProxy.json"), "utf8"),
  ) as { bytecode: { object: Hex } };
  const hash = await owner.deployContract({
    abi: feedAbi,
    bytecode: artifact.bytecode.object,
    args: [8, `RH${ticker} / USD`],
  });
  const r = await sourceReader.waitForTransactionReceipt({ hash });
  return r.contractAddress as Address;
}
/** A round on the real side, at a time of its own. */
async function realRound(ticker: string, price: number, updatedAt: number): Promise<void> {
  const hash = await owner.writeContract({
    address: real[ticker] as Address,
    abi: feedAbi,
    functionName: "push",
    args: [usd(price), BigInt(updatedAt)],
  });
  await sourceReader.waitForTransactionReceipt({ hash });
}
/** The stand-in feed's rounds on the local chain, oldest to newest. */
async function rounds(ticker: string): Promise<[bigint, number][]> {
  const address = mocks[ticker] as Address;
  const [id] = await local.client.readContract({
    address,
    abi: feedAbi,
    functionName: "latestRoundData",
  });
  const out: [bigint, number][] = [];
  for (let n = (1n << 64n) | 1n; n <= id; n++) {
    const r = await local.client.readContract({
      address,
      abi: feedAbi,
      functionName: "getRoundData",
      args: [n],
    });
    out.push([r[1], Number(r[3])]);
  }
  return out;
}
async function tickUntil(done: () => Promise<boolean>, max = 200): Promise<void> {
  for (let i = 0; i < max; i++) {
    await keeper.tick();
    if (await done()) return;
    await local.test.increaseTime({ seconds: 6 });
    await local.test.mine({ blocks: 1 });
  }
  throw new Error(`the keeper did not get there\n${keeperLines.slice(-15).join("\n")}`);
}
const day = (ticker: string) =>
  local.client.readContract({
    address: c.factory,
    abi: marketFactoryAbi,
    functionName: "dayInfo",
    args: [tokens[ticker] as Address, DAY],
  });

beforeAll(async () => {
  source = await startSource();
  for (const t of ["NVDA", "TSLA"]) real[t] = await realFeed(t);
  // The real feeds last moved before the local chain was deployed.
  await realRound("NVDA", 180, T0 - 7_200);
  await realRound("NVDA", 181, T0 - 3_600);
  await realRound("TSLA", 392.8, T0 - 5_400);

  local = await startAnvil(LOCAL_PORT, T0);
  await local.at(T0 + 1);
  const factory = await deployLocal(local.rpc, ["NVDA", "TSLA"]);
  c = await discoverContracts(local.client, factory);
  tokens = await tickerTokens(local.client, c.allowList);
  mocks = {
    NVDA: await feedOf(local.client, c.allowList, tokens.NVDA as Address),
    TSLA: await feedOf(local.client, c.allowList, tokens.TSLA as Address),
  };
  const key = generatePrivateKey();
  await local.test.setBalance({ address: privateKeyToAccount(key).address, value: 10n ** 19n });
  const cfg = loadMirrorConfig({
    SOURCE_RPC_URL: SOURCE_URL,
    RPC_URL: local.rpc,
    FACTORY_ADDRESS: factory,
    MIRROR_PRIVATE_KEY: key,
  });
  ({ mirror } = await openMirror(cfg, {
    real,
    log: () => {},
    clock: () => clock,
    alerts: {
      raise: (k) => {
        alerts.push(k);
        return true;
      },
      resolve: () => {},
    },
  }));
  keeper = await createKeeper(
    loadConfig({
      RPC_URL: local.rpc,
      KEEPER_PRIVATE_KEY: keyOf(4),
      FACTORY_ADDRESS: factory,
      MOCK_ROUNDS: "false",
      LOG_CHUNK_BLOCKS: "5000",
    }),
    { log: (level, msg, f) => void keeperLines.push(`${level} ${msg} ${String(f?.error ?? "")}`) },
  );
}, 600_000);

afterAll(async () => {
  await local?.stop();
  await source?.stop();
});

test("the start: made-up prices give way to the real ones before the keeper lists", async () => {
  expect((await rounds("TSLA")).map((r) => r[0])).toEqual([usd(100)]);
  await local.at(T0 + 600);
  expect(await mirror.pass()).toEqual({ ok: true, written: 2 });
  expect((await rounds("NVDA")).at(-1)).toEqual([usd(181), T0 + 600]);
  expect((await rounds("TSLA")).at(-1)).toEqual([usd(392.8), T0 + 600]);
  expect(await mirror.pass()).toEqual({ ok: true, written: 0 });

  await tickUntil(async () => (await day("TSLA")).markets.length > 0);
  // The keeper lists at the real price; the day that the deploy listed keeps its own reference.
  expect((await day("TSLA")).refPrice8).toBe(usd(392.8));
  expect((await day("NVDA")).refPrice8).toBe(usd(188.12));
}, 300_000);

test("over the bell without the mirror: it catches up round by round, never ahead of the local time", async () => {
  const s = await local.client.readContract({
    address: c.calendar,
    abi: exchangeCalendarAbi,
    functionName: "session",
    args: [DAY],
  });
  const close = Number(s.closeTs);
  const nvda: [number, number][] = [
    [182, close - 9_000],
    [183.5, close - 4_000],
    [184.6, close - 12], // the last one at or before the bell
    [186, close + 30],
    [187.2, close + 500], // still ahead of the local chain
  ];
  for (const [p, t] of nvda) await realRound("NVDA", p, t);
  await realRound("TSLA", 395, close - 2_000);

  const before = (await rounds("NVDA")).length;
  await local.at(close + 60);
  expect(await mirror.pass()).toEqual({ ok: true, written: 5 });
  const expected = nvda.map(([p, t]) => [usd(p), t] as [bigint, number]);
  expect((await rounds("NVDA")).slice(before)).toEqual(expected.slice(0, 4));

  await local.at(close + settlement.SETTLE_DELAY + 260);
  expect(await mirror.pass()).toEqual({ ok: true, written: 1 });
  expect((await rounds("NVDA")).slice(before)).toEqual(expected);
}, 300_000);

test("the keeper settles from the copied rounds, with no mock round of its own", async () => {
  const written = [(await rounds("NVDA")).length, (await rounds("TSLA")).length];
  const markets = [...(await day("NVDA")).markets, ...(await day("TSLA")).markets].filter(
    (m) => m !== zeroAddress,
  );
  expect(markets.length).toBeGreaterThan(7);
  await tickUntil(async () => {
    const states = await Promise.all(
      markets.map((address) =>
        local.client.readContract({ address, abi: iLMSRMarketAbi, functionName: "state" }),
      ),
    );
    return states.every((x) => Number(x) !== 0);
  });
  for (const [t, price] of [
    ["NVDA", 184.6],
    ["TSLA", 395],
  ] as const) {
    const r = await local.client.readContract({
      address: c.oracle,
      abi: settlementOracleAbi,
      functionName: "closeResult",
      args: [tokens[t] as Address, DAY],
    });
    // dayVoid 0: the day is not void.
    expect([t, r.price8, r.final_, Number(r.dayVoid)]).toEqual([t, usd(price), true, 0]);
  }
  expect([(await rounds("NVDA")).length, (await rounds("TSLA")).length]).toEqual(written);
}, 300_000);

test("a silent source: the prices stand still, and one alert after five minutes", async () => {
  const before = await rounds("NVDA");
  await source.stop();
  expect(await mirror.pass()).toEqual({ ok: false, written: 0 });
  expect(alerts).toEqual([]);
  clock += 301;
  expect(await mirror.pass()).toEqual({ ok: false, written: 0 });
  expect(alerts).toEqual(["priceMirrorSilent"]);
  expect(await rounds("NVDA")).toEqual(before);
  await expect(sourceClient(SOURCE_URL).getChainId()).rejects.toThrow();
}, 60_000);
