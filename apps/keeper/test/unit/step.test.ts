// A stock's day waits for a dividend or split step that is still to come, and is listed after it.
import { afterEach, describe, expect, test } from "bun:test";
import { calendar, chain as core, type leftOut, type steps } from "@closari/core";
import { createAlerts, jsonLogger } from "@closari/service";
import { type Address, getAddress } from "viem";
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

async function boot(
  exDays: steps.ExDay[],
  tokens = [T1],
  leftOut?: leftOut.LeftOutLists,
  views: Record<string, Address> = {},
) {
  const chain = new StubChain(tokens);
  for (const [view, token] of Object.entries(views)) chain.views.set(view.toLowerCase(), token);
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
    { log, alerts, exDays, leftOut },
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
    said: (msg: string) => lines.filter((l) => l.msg === msg),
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
      // What the address stands for was read while it answered. Without that it would not be listed.
      k.chain.now = -HOUR;
      await k.until(-60);
      k.chain.tokensFail = fails;
      await k.until(HOUR);
      expect(k.listed()).toHaveLength(1);
      expect(k.keys()).not.toContain(HELD);
    }
  }, 60_000);

  test("on a known ex-day a token that does not answer keeps the day back", async () => {
    const k = await boot([EX]);
    k.chain.now = -HOUR;
    await k.until(-60);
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

describe("a day that is left out, and a stock behind a view", () => {
  const STOCK = `0x${"5c".repeat(20)}` as Address;
  const stocks = [{ ticker: "AAA", symbol: "AAAc", token: STOCK, view: null, feed: STOCK }];
  const LISTS: leftOut.LeftOutLists = {
    stocks,
    days: [
      {
        ticker: "AAA",
        day: calendar.isoOf(FRI),
        reason: "dividend payment",
        source: "https://example.com",
        lookedUp: "2026-12-25",
      },
    ],
  };
  test("the keeper does not list it, says why once, and misses nothing; the other stocks go on", async () => {
    const k = await boot([], [T1, T2], LISTS, { [T1]: STOCK });
    await k.until(HOUR);
    expect(() => k.chain.day(T2, FRI)).not.toThrow();
    expect(() => k.chain.day(T1, FRI)).toThrow();
    expect(
      k.said("the day is not listed: it is on the list of days that are left out"),
    ).toMatchObject([{ level: "info", dayId: FRI, reason: "dividend payment" }]);
    // Also in the session itself: that it is not there is no fault.
    k.chain.now = open - HOUR;
    await k.until(open + 60, 60);
    expect(k.keys().filter((x) => x.startsWith("dayNotListed"))).toEqual([]);
    expect(k.listed()).toHaveLength(1);
  }, 60_000);

  test("the list of Base leaves NVDA's payment days out, by the stock token behind the view", async () => {
    const nvda = core.LAUNCH_STOCKS[0]?.token as Address;
    const { leftOut } = await import("@closari/core");
    const day = calendar.dayIdOf("2026-12-23");
    expect(leftOut.leftOut(nvda, day)?.reason).toBe("dividend payment");
    expect(leftOut.leftOut(nvda, day + 1)).toBeNull();
  });
});

describe("a multiplier that changes with nothing scheduled", () => {
  const STOCK = `0x${"5c".repeat(20)}` as Address;
  test("a split: the day waits until the feed has written since, and the change is reported once", async () => {
    const k = await boot([], [T1], undefined, { [T1]: STOCK });
    k.chain.now = -HOUR;
    await k.until(-1_800);
    k.chain.stepMultiplier(STOCK, 8n * E18);
    k.chain.round = CLOSE - 2 * HOUR;
    await k.until(HOUR);
    expect(k.listed()).toEqual([]);
    expect(k.keys().filter((x) => x.startsWith("multiplierChanged"))).toHaveLength(1);
    expect(k.keys()).toContain(`${HELD}:feed`);
    k.chain.round = CLOSE + HOUR;
    await k.until(HOUR + 60, 5);
    expect(k.listed()).toHaveLength(1);
  }, 60_000);

  test("a feed that refuses to answer after a split holds up its own stock and nobody else", async () => {
    const k = await boot([], [T1, T2], undefined, { [T1]: STOCK });
    k.chain.now = -HOUR;
    await k.until(-1_800);
    k.chain.stepMultiplier(STOCK, 8n * E18);
    k.chain.round = CLOSE - 2 * HOUR;
    // The day before settles by the feed's last round. From then on the feed refuses.
    while (!k.chain.sent.some((x) => x.call === "settleClose") && k.chain.now < HOUR)
      await k.until(k.chain.now + 5, 5);
    k.chain.feedRefuses = true;
    await k.until(HOUR);
    expect(k.keys()).toContain(`${HELD}:feed`);
    expect(() => k.chain.day(T2, FRI)).not.toThrow();
    expect(() => k.chain.day(T1, FRI)).toThrow();
  }, 60_000);

  test("a dividend is smaller than the feed's own step: it is reported, and the next day is listed", async () => {
    const k = await boot([], [T1], undefined, { [T1]: STOCK });
    k.chain.now = -HOUR;
    await k.until(-1_800);
    k.chain.stepMultiplier(STOCK, 1_000_700_000_000_000_000n);
    k.chain.round = CLOSE - 2 * HOUR;
    await k.until(HOUR);
    expect(k.listed()).toHaveLength(1);
    expect(k.keys().filter((x) => x.startsWith("multiplierChanged"))).toHaveLength(1);
  }, 60_000);
});
