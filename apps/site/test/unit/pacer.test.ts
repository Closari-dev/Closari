// How often an open page asks for the price history again.
import { describe, expect, test } from "bun:test";
import { createPacer, QUOTE_PACE, RELOAD_EVERY_MS, RETRY_MS } from "../../src/live/pacer.ts";

function harness(pace: { everyMs?: number; retryMs?: readonly number[] } = {}) {
  let time = 1_000_000;
  let timers: { at: number; run: () => void }[] = [];
  const h = { hidden: false, fail: false, loads: [] as number[] };
  const settle = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const start = time;
  const pacer = createPacer(
    async () => {
      h.loads.push(time - start);
      if (h.fail) throw new Error("429");
    },
    {
      ...pace,
      hidden: () => h.hidden,
      now: () => time,
      setTimeout: (run, ms) => {
        const t = { at: time + ms, run };
        timers.push(t);
        return t;
      },
      clearTimeout: (t) => {
        timers = timers.filter((x) => x !== t);
      },
    },
  );
  /** Lets `ms` pass, running each timer at its time. */
  const pass = async (ms: number) => {
    const end = time + ms;
    for (;;) {
      await settle();
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers = timers.filter((t) => t !== next);
      time = next.at;
      next.run();
    }
    time = end;
  };
  return Object.assign(h, { pacer, pass, timers: () => timers.length });
}

describe("the pace of the history's reloads", () => {
  test("trades every 100 ms for a minute: one load per interval, and one after the last trade", async () => {
    const h = harness();
    for (let i = 0; i < 600; i++) {
      h.pacer.ask();
      await h.pass(100);
    }
    await h.pass(10 * RELOAD_EVERY_MS);
    expect(h.loads).toEqual([0, 1, 2, 3, 4].map((n) => n * RELOAD_EVERY_MS));
    expect(h.timers()).toBe(0);
  });
  test("the quote: a price every 200 ms for 12 seconds, then a refusal", async () => {
    const h = harness(QUOTE_PACE);
    for (let i = 0; i < 60; i++) {
      h.pacer.ask();
      await h.pass(200);
    }
    await h.pass(30_000);
    expect(h.loads).toEqual([0, 3_000, 6_000, 9_000, 12_000]);
    h.fail = true;
    const from = h.loads.length;
    h.pacer.ask();
    await h.pass(100_000);
    const waits = h.loads.slice(from).map((t, i, all) => t - (all[i - 1] ?? t));
    expect(waits.slice(0, 6)).toEqual([0, 3_000, 6_000, 12_000, 24_000, 24_000]);
  });
  test("a single trade loads at once and once", async () => {
    const h = harness();
    h.pacer.ask();
    await h.pass(10 * RELOAD_EVERY_MS);
    expect(h.loads).toEqual([0]);
  });
  test("a refusal is tried again with growing waits, trades or not; after a success the pace is the usual one", async () => {
    const h = harness();
    h.fail = true;
    h.pacer.ask();
    for (let i = 0; i < 60; i++) {
      await h.pass(1_000);
      h.pacer.ask();
    }
    expect(h.loads).toEqual([0, 5_000, 15_000, 35_000]);
    h.fail = false;
    await h.pass(20_000);
    expect(h.loads.at(-1)).toBe(75_000);
    h.fail = true;
    await h.pass(100_000);
    const from = h.loads.length;
    h.pacer.ask();
    await h.pass(4_999);
    expect(h.loads).toHaveLength(from + 1);
    await h.pass(1);
    expect(h.loads).toHaveLength(from + 2);
  });
  test("the wait stops growing at its longest", async () => {
    const h = harness();
    h.fail = true;
    h.pacer.ask();
    await h.pass(1_000_000);
    const longest = RETRY_MS.at(-1) as number;
    const [a, b, c] = h.loads.slice(-3) as [number, number, number];
    expect([b - a, c - b]).toEqual([longest, longest]);
  });
  test("a hidden tab loads nothing, and once when it is seen again", async () => {
    const h = harness();
    h.hidden = true;
    for (let i = 0; i < 100; i++) {
      h.pacer.ask();
      await h.pass(1_000);
    }
    expect(h.loads).toEqual([]);
    h.hidden = false;
    h.pacer.wake();
    await h.pass(10 * RELOAD_EVERY_MS);
    expect(h.loads).toEqual([100_000]);
    // Shown again without anything new: nothing.
    h.pacer.wake();
    await h.pass(10 * RELOAD_EVERY_MS);
    expect(h.loads).toHaveLength(1);
  });
  test("hidden while a load waits for its time: it waits for the tab", async () => {
    const h = harness();
    h.pacer.ask();
    await h.pass(1_000);
    h.pacer.ask();
    h.hidden = true;
    await h.pass(10 * RELOAD_EVERY_MS);
    expect(h.loads).toEqual([0]);
    h.hidden = false;
    h.pacer.wake();
    await h.pass(1);
    expect(h.loads).toHaveLength(2);
  });
  test("nothing after stop", async () => {
    const h = harness();
    h.pacer.ask();
    await h.pass(1);
    h.pacer.ask();
    h.pacer.stop();
    h.pacer.ask();
    await h.pass(10 * RELOAD_EVERY_MS);
    expect(h.loads).toEqual([0]);
  });
});
