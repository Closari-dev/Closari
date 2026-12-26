import { describe, expect, test } from "bun:test";
import { MULTIPLIER_EVENT } from "@closari/service";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  type Hex,
  type Log,
  parseAbiParameters,
  RpcRequestError,
} from "viem";
import { iLMSRMarketAbi, marketFactoryAbi } from "../../src/abis.ts";
import { Discovery, REREAD_BLOCKS, type SeenLog } from "../../src/discovery.ts";

const F = "0x00000000000000000000000000000000000000F1" as Address;
const AL = "0x00000000000000000000000000000000000000A1" as Address;
const P = "0x00000000000000000000000000000000000000B1" as Address;
const T = "0x00000000000000000000000000000000000000C1" as Address;
const M1 = "0x00000000000000000000000000000000000000D1" as Address;
const M2 = "0x00000000000000000000000000000000000000D2" as Address;
const ALICE = getAddress("0x00000000000000000000000000000000000000e1"); // EIP-55 form, as the keeper normalises
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

const log = (
  eventName: string,
  address: Address,
  blockNumber: bigint,
  logIndex: number,
  args: Record<string, unknown>,
): SeenLog => ({ eventName, address, blockNumber, logIndex, args });

describe("Discovery.apply", () => {
  test("records listings, assets, traders, deferred claims and receivers; ignores strangers", () => {
    const d = new Discovery({ factory: F, allowList: AL, pool: P }, 0n, {
      getLogs: async () => [],
    });
    const trades = d.apply([
      log("Trade", M1, 5n, 0, { owner: ALICE }), // later block, listed below: order by block
      log("DayListed", F, 3n, 1, { token: T, dayId: 20782, markets: [M1, ZERO, M2] }),
      log("AssetSet", AL, 1n, 0, { token: T, asset: { listed: true } }),
      log("ClaimDeferred", M2, 6n, 0, { account: ALICE }),
      log("WithdrawDeferred", P, 7n, 0, { receiver: ALICE }),
      log("WithdrawDeferred", M1, 7n, 1, { receiver: M1 }), // not the pool
      log("DayListed", AL, 3n, 2, { token: T, dayId: 1, markets: [M1] }), // not the factory
      log("Trade", "0x00000000000000000000000000000000000000ff" as Address, 8n, 0, {
        owner: ALICE,
      }), // unknown market
    ]);
    expect(d.markets.get(M1)).toEqual({ token: T, dayId: 20782 });
    expect(d.markets.size).toBe(2);
    expect([...(d.traders.get(M1) ?? [])]).toEqual([ALICE]);
    expect([...(d.deferredClaims.get(M2) ?? [])]).toEqual([ALICE]);
    expect([...d.deferredReceivers]).toEqual([ALICE]);
    expect([...d.tokens]).toEqual([[T, 1n]]);
    expect(trades).toEqual([{ market: M1, owner: ALICE, blockNumber: 5n }]);
  });
});

describe("Discovery.sync", () => {
  type Query = { address?: Address[]; fromBlock: bigint; toBlock: bigint };
  const raw = (address: Address, blockNumber: bigint, topics: Hex[], data: Hex) =>
    ({ address, blockNumber, logIndex: 0, topics, data }) as unknown as Log;
  const listed = (block: bigint) =>
    raw(
      F,
      block,
      encodeEventTopics({
        abi: marketFactoryAbi,
        eventName: "DayListed",
        args: { token: T, dayId: 20782 },
      } as never) as Hex[],
      encodeAbiParameters(parseAbiParameters("int64, uint80, uint256, address[]"), [
        1n,
        1n,
        1n,
        [M1],
      ]),
    );
  const traded = (block: bigint, topicsOnly = false) =>
    raw(
      M1,
      block,
      encodeEventTopics({
        abi: iLMSRMarketAbi,
        eventName: "Trade",
        args: { owner: ALICE, outcome: 0, builder: ZERO },
      }) as Hex[],
      topicsOnly
        ? "0x"
        : encodeAbiParameters(parseAbiParameters("bool, uint256, uint256, uint256, uint256[]"), [
            true,
            1n,
            1n,
            0n,
            [1n],
          ]),
    );
  const refusal = () =>
    new RpcRequestError({
      body: { method: "eth_getLogs" },
      error: { code: -32005, message: "query returned more than 10000 results" },
      url: "https://rpc.example",
    });

  /** A discovery from block 10 over `logs`; `answer` may refuse a query. */
  function over(logs: Log[], answer: (q: Query) => Error | undefined = () => undefined) {
    const queries: Query[] = [];
    const d = new Discovery({ factory: F, allowList: AL, pool: P }, 10n, {
      initialSpan: 1_000n,
      sleep: async () => {},
      getLogs: async (q) => {
        queries.push(q);
        const e = answer(q);
        if (e) throw e;
        const inRange = logs.filter(
          (l) => (l.blockNumber ?? 0n) >= q.fromBlock && (l.blockNumber ?? 0n) <= q.toBlock,
        );
        // As Base's public RPCs do.
        if (!q.address?.length || q.address.length > 10) throw new Error("addresses");
        return inRange.filter((l) => q.address?.includes(getAddress(l.address)));
      },
    });
    return { d, queries };
  }

  test("everything is asked by address, a market in the page that lists it; the last blocks are read again", async () => {
    const { d, queries } = over([listed(20n), traded(30n)]);
    expect(await d.sync(1_500n, 1_000)).toBe(true);
    expect(queries.map((q) => [q.address, q.fromBlock, q.toBlock])).toEqual([
      [[getAddress(F), AL, P], 10n, 1_009n],
      [[M1], 10n, 1_009n],
      [[getAddress(F), AL, P], 1_010n, 1_500n],
      [[M1], 1_010n, 1_500n],
    ]);
    expect(d.takeTrades()).toEqual([{ market: M1, owner: ALICE, blockNumber: 30n }]);
    expect(d.takeTrades()).toEqual([]);
    queries.length = 0;
    expect(await d.sync(1_501n, 1_000)).toBe(true);
    expect(queries[0]).toMatchObject({ fromBlock: 1_501n - REREAD_BLOCKS, toBlock: 1_501n });
    expect(d.cursor).toBe(1_501n);
  });

  test("a log that a lagging node left out is found by the next sync", async () => {
    const logs = [listed(20n)];
    const { d } = over(logs);
    await d.sync(100n, 1_000);
    logs.push(traded(99n));
    await d.sync(101n, 1_000);
    expect([...(d.traders.get(M1) ?? [])]).toEqual([ALICE]);
  });

  test("a page that fails never moves the cursor past what was read, and the next sync goes on from there", async () => {
    let broken = true;
    const { d } = over([listed(20n), traded(1_200n)], (q) =>
      broken && q.toBlock >= 1_100n ? new Error("connection refused") : undefined,
    );
    expect(await d.sync(1_500n, 1_000)).toBe(false);
    expect([d.cursor, d.failures]).toEqual([1_009n, 1]);
    expect(d.markets.size).toBe(1);
    expect(await d.sync(1_500n, 1_000)).toBe(false);
    expect([d.cursor, d.failures]).toEqual([1_009n, 2]);
    broken = false;
    expect(await d.sync(1_500n, 1_000)).toBe(true);
    expect([d.cursor, d.failures]).toEqual([1_500n, 0]);
    expect(d.traders.get(M1)?.size).toBe(1);
  });

  test("a range limit shrinks the page instead of failing the sync", async () => {
    const { d } = over([listed(20n), traded(700n)], (q) =>
      q.toBlock - q.fromBlock >= 100n ? refusal() : undefined,
    );
    expect(await d.sync(900n, 1_000)).toBe(true);
    expect(d.traders.get(M1)?.size).toBe(1);
  });

  test("a slow sync does not hold the caller: it goes on in the background, one read at a time", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let running = 0;
    let most = 0;
    const d = new Discovery({ factory: F, allowList: AL, pool: P }, 10n, {
      getLogs: async (q) => {
        if (q.address) most = Math.max(most, ++running);
        await gate;
        if (q.address) running--;
        return [];
      },
    });
    const t0 = performance.now();
    expect(await d.sync(50n, 20)).toBe(false);
    expect(await d.sync(60n, 20)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect([d.cursor, d.failures]).toEqual([9n, 0]);
    release();
    expect(await d.sync(60n, 1_000)).toBe(true);
    expect(most).toBe(1);
  });

  test("before anything is listed no request goes out without an address", async () => {
    const { d, queries } = over([]);
    expect(await d.sync(100n, 1_000)).toBe(true);
    expect(queries.map((q) => q.address?.length)).toEqual([3]);
  });

  test("a stock token's own event says when its multiplier changed; read twice, it is one change", async () => {
    const S = "0x00000000000000000000000000000000000000AB" as Address;
    const step: Log = {
      address: S,
      blockNumber: 40n,
      logIndex: 1,
      topics: encodeEventTopics({ abi: [MULTIPLIER_EVENT] }),
      data: encodeAbiParameters(parseAbiParameters("uint256, uint256, uint256"), [5n, 6n, 1_000n]),
    } as unknown as Log;
    const queries: Query[] = [];
    const d = new Discovery({ factory: F, allowList: AL, pool: P }, 10n, {
      watched: [T],
      stockToken: (t) => (t === T ? S : undefined),
      getLogs: async (q) => {
        queries.push(q);
        return q.address?.includes(S) && q.fromBlock <= 40n && q.toBlock >= 40n ? [step] : [];
      },
    });
    await d.sync(50n, 1_000);
    await d.sync(51n, 1_000);
    expect(d.multiplierSteps.get(S)).toEqual([{ from: 5n, to: 6n, at: 1_000, block: 40n }]);
    expect(queries.filter((q) => q.address?.includes(S))).toHaveLength(2);
  });

  test("a log with a market's topic that does not decode is another contract's", async () => {
    const { d } = over([listed(20n), traded(30n, true)]);
    expect(await d.sync(40n, 1_000)).toBe(true);
    expect(d.takeTrades()).toEqual([]);
  });
});
