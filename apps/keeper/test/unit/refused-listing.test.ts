// A listing that is refused: when it only has to wait for the feeds nobody is told, and when the pool is too small somebody is
// told at once.
import { afterEach, describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { createAlerts, jsonLogger } from "@closari/service";
import { getAddress } from "viem";
import { loadConfig } from "../../src/config.ts";
import { createKeeper } from "../../src/keeper.ts";
import { addr, CLOSE, D, T1 } from "./fixtures.ts";
import { FACTORY, StubChain } from "./stub-chain.ts";

const FRI = D + 2; // Thursday is a holiday
const HOUR = 3_600;
/** The feeds write until 20:00 ET of the last session's day, and again from 20:00 ET on the eve of the next one. */
const REST = calendar.etToUtcSeconds(calendar.isoOf(D), 20, 0) - CLOSE;
const REOPEN = calendar.etToUtcSeconds(calendar.isoOf(FRI - 1), 20, 0) - CLOSE;
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

async function boot(tokens = [T1]) {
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
    { log, alerts },
  );
  return {
    chain,
    lines,
    until: async (end: number, step = 600) => {
      for (; chain.now < end; chain.now += step) await keeper.tick();
    },
    keys: () => alerts.sent.map((a) => a.key),
    sent: alerts.sent,
    resolved: () => lines.filter((l) => l.msg === "alert resolved").map((l) => l.alert),
    waits: () => lines.filter((l) => String(l.msg).startsWith("the feeds rest")),
  };
}
const STUCK = `action:listDay:stuck:${getAddress(T1)}:${FRI}`;

describe("a listing that waits for the feeds", () => {
  test("a stale reference is quiet while they rest, and one line says until when", async () => {
    const k = await boot();
    k.chain.refuse.listDay = "ReferenceStale";
    k.chain.now = REST;
    await k.until(REOPEN);
    expect(k.keys().filter((x) => x.startsWith("action:"))).toEqual([]);
    expect(k.waits()).toHaveLength(1);
    expect(k.waits()[0]).toMatchObject({
      level: "info",
      dayId: FRI,
      reopens: new Date((CLOSE + REOPEN) * 1_000).toISOString(),
    });
    // They write again, and the keeper lists within ten minutes.
    k.chain.refuse.listDay = undefined;
    await k.until(REOPEN + 1_200);
    expect(k.chain.sent.at(-1)?.call).toBe("listDay");
  }, 60_000);

  test("feeds that stay silent after the hour they should reopen alert within two hours", async () => {
    const k = await boot();
    k.chain.refuse.listDay = "ReferenceStale";
    k.chain.now = REOPEN - 2 * HOUR;
    await k.until(REOPEN);
    expect(k.keys()).not.toContain(STUCK);
    await k.until(REOPEN + 2 * HOUR);
    expect(k.keys()).toContain(STUCK);
  }, 60_000);

  test("before they rest a stale reference is a fault", async () => {
    const k = await boot();
    k.chain.refuse.listDay = "ReferenceStale";
    k.chain.now = 600;
    await k.until(REST);
    expect(k.keys()).toContain(STUCK);
    expect(k.waits()).toEqual([]);
  }, 60_000);
});

describe("a pool that is too small for a day", () => {
  const KEY = `poolTooSmall:${FRI}`;

  test.each(["NoMarketsOpened", "ReserveCapExceeded"])(
    "%s: critical at the opening refusal, with what to do, and no warn beside it",
    async (refusal) => {
      const k = await boot();
      k.chain.refuse.listDay = refusal;
      k.chain.now = 400;
      await k.until(700, 60);
      const at = k.lines.find((l) => l.alert === KEY);
      expect(at).toMatchObject({ level: "error", severity: "critical", dayId: FRI });
      expect(k.sent.find((a) => a.key === KEY)?.msg).toContain("too small");
      await k.until(3 * HOUR);
      expect(k.keys().filter((x) => x.startsWith("action:"))).toEqual([]);
      // Hourly until somebody has topped it up; then the keeper lists, and the alert is over.
      expect(k.keys().filter((x) => x === KEY).length).toBeGreaterThanOrEqual(2);
      k.chain.refuse.listDay = undefined;
      await k.until(3 * HOUR + 1_800);
      expect(k.chain.sent.at(-1)?.call).toBe("listDay");
      expect(k.resolved()).toContain(KEY);
    },
    60_000,
  );

  test("the weekend does not hide it", async () => {
    const k = await boot();
    k.chain.refuse.listDay = "NoMarketsOpened";
    k.chain.now = REST;
    await k.until(REST + 1_200);
    expect(k.keys()).toContain(KEY);
  }, 60_000);

  test("one post for a day, not one for each stock", async () => {
    const k = await boot([T1, addr(0xa2), addr(0xa3)]);
    k.chain.refuse.listDay = "NoMarketsOpened";
    k.chain.now = 400;
    await k.until(1_500, 60);
    expect(k.keys().filter((x) => x.startsWith("poolTooSmall"))).toEqual([KEY]);
  }, 60_000);

  test("a stock that is refused while another one of the same evening is traded already: critical too", async () => {
    const other = addr(0xa2);
    const k = await boot([T1, other]);
    k.chain.now = 310;
    await k.until(700, 60);
    expect(k.chain.day(T1, FRI).live).toBe(true);
    // The pool has room for one stock only.
    k.chain.unlist(other, FRI);
    k.chain.trade(addr(0xbb01), k.chain.day(T1, FRI));
    k.chain.refuse.listDay = "ReserveCapExceeded";
    await k.until(1_500, 60);
    expect(k.keys()).toContain(KEY);
  }, 60_000);

  test("no room while an earlier day still waits for its sweep is no small pool: the sweep makes room", async () => {
    const k = await boot();
    k.chain.refuse.sweep = "FeesFirst";
    k.chain.refuse.listDay = "ReserveCapExceeded";
    k.chain.now = 310;
    // The keeper tries the listing all the same 2.5 hours after the bell.
    await k.until(9_000 + 2 * HOUR, 300);
    expect(k.keys().filter((x) => x.startsWith("poolTooSmall"))).toEqual([]);
    expect(k.keys()).toContain(STUCK);
  }, 60_000);
});
