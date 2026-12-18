import { describe, expect, test } from "bun:test";
import { type Address, getAddress } from "viem";
import { Discovery, type SeenLog } from "../../src/discovery.ts";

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
    const d = new Discovery({ factory: F, allowList: AL, pool: P }, 0n);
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
    expect(d.listedTokens()).toEqual([T]);
    expect(trades).toEqual([{ market: M1, owner: ALICE, blockNumber: 5n }]);
  });

  test("an asset unlisted later drops out; sync scans in chunks and moves the cursor", async () => {
    const d = new Discovery({ factory: F, allowList: AL, pool: P }, 10n);
    const ranges: [bigint, bigint][] = [];
    const client = {
      getLogs: (async (a: { fromBlock: bigint; toBlock: bigint }) => {
        ranges.push([a.fromBlock, a.toBlock]);
        if (a.fromBlock === 10n)
          return [
            {
              eventName: "AssetSet",
              address: AL.toLowerCase(),
              blockNumber: 11n,
              logIndex: 0,
              args: { token: T, asset: { listed: true } },
            },
          ];
        return [
          {
            eventName: "AssetSet",
            address: AL.toLowerCase(),
            blockNumber: 25n,
            logIndex: 0,
            args: { token: T, asset: { listed: false } },
          },
        ];
      }) as never,
    };
    await d.sync(client, 34n, 10n);
    expect(ranges).toEqual([
      [10n, 19n],
      [20n, 29n],
      [30n, 34n],
    ]);
    expect(d.cursor).toBe(34n);
    expect(d.listedTokens()).toEqual([]);
    await d.sync(client, 34n, 10n);
    expect(ranges.length).toBe(3); // nothing new
  });
});
