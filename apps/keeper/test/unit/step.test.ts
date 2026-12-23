// A stock's day waits for a dividend or split step that is still to come, and is listed after it.
import { afterEach, describe, expect, test } from "bun:test";
import { calendar, type steps } from "@closari/core";
import { createAlerts, jsonLogger } from "@closari/service";
import { getAddress } from "viem";
import { loadConfig } from "../../src/config.ts";
import { createKeeper } from "../../src/keeper.ts";
import { CLOSE, D, T1, T2 } from "./fixtures.ts";
import { FACTORY, StubChain } from "./stub-chain.ts";

const FRI = D + 2; // Thursday is a holiday
const E18 = 10n ** 18n;
const NEXT = 1_001_106_800_000_000_000n;
const HOUR = 3_600;
const STEP = 15_354; // seconds after the bell: 20:15:54 ET
const open = (calendar.sessionFor(calendar.isoOf(FRI))?.openTs ?? 0) - CLOSE;
const EX: steps.ExDay = {
  ticker: "AAA",
  token: T1,
  day: calendar.isoOf(FRI),
  kind: "dividend",
  source: "https://example.com",
};
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

async function boot(exDays: steps.ExDay[], tokens = [T1]) {
  const chain = new StubChain(tokens);
  stops.push(() => chain.stop());
  const lines: Record<string, unknown>[] = [];
  const log = jsonLogger((l) => lines.push(JSON.parse(l)), "debug");
  const alerts = createAlerts({ log, clock: () => chain.now });
  const env = {
    RPC_URL: chain.url,
    KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    FACTORY_ADDRESS: FACTORY,
    LIST_EARLY_CLOSE: "true",
  };
  const keeper = await createKeeper(
    loadConfig(env, () => {}),
    { log, alerts, exDays },
  );
  return {
    chain,
    until: async (end: number, step = 600) => {
      for (; chain.now < end; chain.now += step) await keeper.tick();
      chain.now = end;
      await keeper.tick();
    },
    apply: () => {
      chain.multiplier = { now: NEXT, next: NEXT, effectiveAt: BigInt(CLOSE + chain.now) };
    },
    listed: () => chain.sent.filter((s) => s.call === "listDay"),
    /** Ticks ten minutes apart also bring the alert of a day settled late. */
    keys: () => alerts.sent.map((a) => a.key).filter((x) => !x.startsWith("noDayFinal")),
    infos: () => lines.filter((l) => l.msg === "the day waits for the stock's step"),
  };
}
const HELD = `dayHeldBack:${getAddress(T1)}:${FRI}`;

describe("a stock's day before a dividend or split step", () => {
  test("a known ex-day is not listed until the token has its new multiplier, and that is said once", async () => {
    const k = await boot([EX]);
    await k.until(STEP - 1);
    expect(k.listed()).toEqual([]);
    expect(k.keys().filter((x) => x === HELD)).toHaveLength(1);
    expect(k.infos()).toHaveLength(1);
    expect(k.infos()[0]).toMatchObject({ level: "info", dayId: FRI, ticker: "AAA", exDay: EX.day });
    k.chain.now = STEP;
    k.apply();
    await k.until(STEP + 60, 5);
    expect(k.listed()).toHaveLength(1);
    expect(k.keys().filter((x) => x === HELD)).toHaveLength(1);
  }, 60_000);

  test("the other stocks are listed as always", async () => {
    const k = await boot([EX], [T1, T2]);
    await k.until(HOUR);
    expect(k.listed()).toHaveLength(1);
    expect(() => k.chain.day(T2, FRI)).not.toThrow();
    expect(() => k.chain.day(T1, FRI)).toThrow();
  }, 60_000);

  test("without a step ahead the day is listed at once, also when the token does not answer", async () => {
    for (const fails of [false, true]) {
      const k = await boot([]);
      k.chain.tokensFail = fails;
      await k.until(HOUR);
      expect(k.listed()).toHaveLength(1);
      expect(k.keys()).not.toContain(HELD);
    }
  }, 60_000);

  test("on a known ex-day a token that does not answer keeps the day back", async () => {
    const k = await boot([EX]);
    k.chain.tokensFail = true;
    k.apply();
    await k.until(HOUR);
    expect(k.listed()).toEqual([]);
    k.chain.tokensFail = false;
    k.chain.multiplier.effectiveAt = BigInt(CLOSE + k.chain.now);
    await k.until(HOUR + 60, 5);
    expect(k.listed()).toHaveLength(1);
  }, 60_000);

  test("a change that the token itself has pending keeps the day back, and no refusal is reported", async () => {
    const k = await boot([]);
    k.chain.multiplier = { now: E18, next: NEXT, effectiveAt: BigInt(CLOSE + STEP) };
    k.chain.refuse.listDay = "CorporateActionPending";
    await k.until(STEP - 1);
    expect(k.keys()).toEqual([HELD]);
    k.chain.now = STEP;
    k.chain.refuse.listDay = undefined;
    k.apply();
    await k.until(STEP + 60, 5);
    expect(k.listed()).toHaveLength(1);
  }, 60_000);

  test("a skipped day is not talked about", async () => {
    const k = await boot([EX]);
    k.chain.skipped = true;
    await k.until(HOUR);
    expect([k.listed(), k.keys()]).toEqual([[], []]);
  }, 60_000);

  test("a day that stayed out for its step is no missed listing; a stock without a step is", async () => {
    // A split takes effect at the open. Nobody lists the second stock either.
    const k = await boot([{ ...EX, kind: "split" }], [T1, T2]);
    k.chain.refuse.listDay = "SweepsPending";
    k.chain.now = open - HOUR;
    await k.until(open - HOUR + 5, 5);
    const missed = () => [...new Set(k.keys().filter((x) => x.startsWith("dayNotListed")))];
    expect(missed()).toEqual([`dayNotListed:${getAddress(T2)}:${FRI}`]);
  }, 60_000);
});
