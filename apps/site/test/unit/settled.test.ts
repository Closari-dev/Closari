// Holdings after an own fill: an answer that is older than the fill is asked for again.
import { describe, expect, test } from "bun:test";
import { AGAIN_MS, createSettled, type Dated } from "../../src/live/settled.ts";

type Answer = Dated<string> | Error;
function harness(o: { known?: () => number; everyMs?: number; least?: number } = {}) {
  let time = 0;
  let timers: { at: number; run: () => void }[] = [];
  const waiting: ((a: Answer) => void)[] = [];
  const shown: string[] = [];
  const asked: number[] = [];
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const s = createSettled<string>(
    () => {
      asked.push(time);
      return new Promise((resolve, reject) =>
        waiting.push((a) => (a instanceof Error ? reject(a) : resolve(a))),
      );
    },
    {
      onValue: (v, settled) => shown.push(settled ? v : `${v}?`),
      onError: (e) => shown.push((e as Error).message),
      onOutdated: () => shown.push("outdated"),
      known: o.known,
      everyMs: o.everyMs,
      setTimeout: (run, ms) => {
        const t = { at: time + ms, run };
        timers.push(t);
        return t;
      },
      clearTimeout: (t) => {
        timers = timers.filter((x) => x !== t);
      },
    },
    o.least,
  );
  return {
    s,
    shown,
    asked,
    inFlight: () => waiting.length,
    async answer(a: Answer) {
      (waiting.shift() as (a: Answer) => void)(a);
      await flush();
    },
    async pass(ms: number) {
      const end = time + ms;
      for (;;) {
        const t = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!t) break;
        timers = timers.filter((x) => x !== t);
        time = t.at;
        t.run();
        await flush();
      }
      time = end;
    },
  };
}

describe("reads that show the user's own transactions", () => {
  test("the recorded race: the fill is in 304, the answer after it holds 303, and the next one is asked for", async () => {
    const h = harness();
    await h.answer({ value: "none", block: 298 });
    h.s.need(304);
    await h.answer({ value: "none", block: 303 });
    expect(h.shown).toEqual(["none", "outdated", "none?"]);
    expect(h.inFlight()).toBe(0);
    await h.pass(AGAIN_MS[0] as number);
    await h.answer({ value: "10 shares", block: 304 });
    expect(h.shown.at(-1)).toBe("10 shares");
    // Settled: nothing more is asked for.
    await h.pass(600_000);
    expect(h.inFlight()).toBe(0);
  });
  test("an answer already on its way when the fill comes does not count", async () => {
    const h = harness();
    h.s.need(304);
    expect(h.inFlight()).toBe(1);
    await h.answer({ value: "none", block: 303 });
    expect(h.inFlight()).toBe(1); // asked for again at once
    await h.answer({ value: "10 shares", block: 305 });
    expect(h.shown).toEqual(["outdated", "none?", "10 shares"]);
  });
  test("however long the source is behind, it is asked again, with growing waits", async () => {
    const h = harness();
    await h.answer({ value: "none", block: 1 });
    h.s.need(9);
    for (let i = 0; i < 12; i++) {
      await h.answer({ value: "none", block: 8 });
      expect(h.inFlight()).toBe(0);
      await h.pass(30_000);
      expect(h.inFlight()).toBe(1);
    }
    await h.answer({ value: "all", block: 9 });
    expect(h.shown.at(-1)).toBe("all");
  });
  test("a source known to have reached the block is asked at once, not after a wait", async () => {
    let known = 303;
    const h = harness({ known: () => known });
    await h.answer({ value: "none", block: 303 });
    h.s.need(304);
    known = 304; // this answer says that it reached 304, but it may have been read before
    await h.answer({ value: "none", block: 303 });
    await h.pass(0);
    expect(h.inFlight()).toBe(1);
    await h.answer({ value: "10 shares", block: 304 });
    expect(h.shown.at(-1)).toBe("10 shares");
  });
  test("a source that says it is there and answers from before is asked with growing waits, not in a loop", async () => {
    const h = harness({ known: () => 304 });
    await h.answer({ value: "none", block: 298 });
    h.s.need(304);
    await h.answer({ value: "none", block: 298 });
    await h.pass(0);
    expect(h.inFlight()).toBe(1);
    await h.answer({ value: "none", block: 298 });
    await h.pass((AGAIN_MS[1] as number) - 1);
    expect(h.inFlight()).toBe(0);
    await h.pass(1);
    expect(h.inFlight()).toBe(1);
    await h.answer({ value: "10 shares", block: 304 });
    expect(h.shown.at(-1)).toBe("10 shares");
  });
  test("a failure is tried again, never at once", async () => {
    const h = harness({ known: () => 99 });
    await h.answer(new Error("429"));
    await h.pass(0);
    expect(h.inFlight()).toBe(0);
    await h.pass(AGAIN_MS[0] as number);
    await h.answer({ value: "ok", block: null });
    expect(h.shown).toEqual(["429", "ok"]);
  });
  test("a page opened after the fill knows the block from the start; an unknown block is too old", async () => {
    const h = harness({ least: 304 });
    await h.answer({ value: "none", block: null });
    expect(h.shown).toEqual(["none?"]);
    await h.pass(AGAIN_MS[0] as number);
    await h.answer({ value: "10 shares", block: 304 });
    expect(h.shown.at(-1)).toBe("10 shares");
  });
  test("the usual interval, and nothing after stop", async () => {
    const h = harness({ everyMs: 30_000 });
    await h.answer({ value: "a", block: 1 });
    await h.pass(30_000);
    expect(h.asked).toEqual([0, 30_000]);
    h.s.stop();
    await h.answer({ value: "b", block: 2 });
    h.s.reload();
    await h.pass(600_000);
    expect(h.shown).toEqual(["a"]);
    expect(h.asked).toHaveLength(2);
  });
});
