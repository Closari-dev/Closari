import { describe, expect, test } from "bun:test";
import { iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { decodeLogs, type Known, LogDecodeError } from "../../src/decode.ts";
import { A, fakeLog, SCENARIO as S } from "../support/index.ts";

const known = (): Known => ({ core: new Map([[S.c.factory, "factory"]]), markets: new Map() });
const trade = (market: `0x${string}`, block: number, logIndex: number) =>
  fakeLog(
    iLMSRMarketAbi,
    "Trade",
    {
      owner: S.alice,
      outcome: 1,
      isBuy: true,
      shares: 1n,
      gross: 1n,
      fee: 0n,
      builder: A(0),
      pricesWad: [1n, 2n],
    },
    { address: market, block, logIndex },
  );

describe("decodeLogs", () => {
  test("a DayListed earlier in the page admits its markets; sorting puts it before the trades", () => {
    const k = known();
    const r = decodeLogs(
      [
        trade(S.m0, 9, 0),
        fakeLog(
          marketFactoryAbi,
          "DayListed",
          {
            token: S.token,
            dayId: S.day,
            refPrice8: 1n,
            refRoundId: 0n,
            multiplier: 1n,
            markets: [S.m0, A(0)],
          },
          { address: S.c.factory, block: 8, logIndex: 3 },
        ),
        trade(A(0xbad), 9, 1),
      ],
      k,
    );
    expect(r.events.map((e) => `${e.contract}.${e.name}`)).toEqual([
      "factory.DayListed",
      "market.Trade",
    ]);
    expect(r.dropped).toBe(1);
    expect(k.markets.has(S.m0)).toBe(true);
  });
  test("a core address cannot emit another contract's event", () => {
    const r = decodeLogs([trade(S.c.factory, 1, 0)], known());
    expect([r.events.length, r.dropped]).toEqual([0, 1]);
  });
  test("a log from a core contract that does not decode throws; from an unknown emitter it is dropped", () => {
    const good = trade(S.m0, 1, 0);
    const bad = (address: `0x${string}`) => ({ ...good, address, data: "0x" as const });
    const k = known();
    k.markets.set(S.m0, null);
    expect(() => decodeLogs([bad(S.c.factory)], k)).toThrow(LogDecodeError);
    expect(() => decodeLogs([bad(S.m0)], k)).toThrow(LogDecodeError);
    const r = decodeLogs([bad(A(0xbad))], k);
    expect([r.events.length, r.dropped]).toEqual([0, 1]);
  });
});
