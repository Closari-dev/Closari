// The app's one lock: an action that waits for a node must not ask the wallet for something that nobody waits for any more, and
// never beside another one; an action that has asked is not cut off.
import { describe, expect, test } from "bun:test";
import {
  createActions,
  LEFT_TEXT,
  otherActionText,
  SILENT_TEXT,
  WALLET_CHANGED_TEXT,
} from "../../src/live/tx/actions.ts";
import type { TxStep } from "../../src/live/tx/send.ts";

const same = () => true;
const start = (a: ReturnType<typeof createActions>, label = "Deposit", isSame = same) => {
  const action = a.begin(label, isSame);
  if (!action) throw new Error("locked");
  return action;
};
const step = (over: Partial<TxStep>): TxStep => ({
  ...{ id: "a", label: "Deposit", hash: null, status: "wallet", block: null, error: null },
  ...over,
});

describe("the lock", () => {
  test("one action at a time, whatever page it is on", () => {
    const a = createActions();
    const first = start(a);
    expect(a.begin("Stake", same)).toBeNull();
    expect(a.get().current).toEqual({ label: "Deposit", isAsked: false });
    expect(otherActionText({ label: "Deposit", isAsked: true })).toContain("in your wallet");
    first.end();
    expect(a.get().current).toBeNull();
    const second = start(a, "Stake");
    // An old action that ends late does not take the lock from the new one.
    first.end();
    expect(a.get().current?.label).toBe("Stake");
    second.end();
  });

  test("left before the wallet was asked: stopped at once, said in the list, and the next one can start", () => {
    const a = createActions();
    const first = start(a);
    a.leave();
    expect(a.get().steps).toMatchObject([
      { label: "Deposit", status: "stopped", error: LEFT_TEXT },
    ]);
    const second = start(a);
    expect(() => first.gate.ask()).toThrow(LEFT_TEXT);
    expect(a.get().steps).toHaveLength(1);
    expect(a.get().current).toEqual({ label: "Deposit", isAsked: false });
    expect(() => second.gate.ask()).not.toThrow();
  });

  test("left after the wallet was asked: it keeps the lock until it is decided, and asks for nothing more", () => {
    const a = createActions();
    const first = start(a);
    first.gate.ask();
    a.leave();
    expect(a.get().steps).toEqual([]);
    expect(a.begin("Stake", same)).toBeNull();
    // The approval is confirmed; the deposit itself was not asked for yet.
    first.gate.decided();
    expect(a.begin("Stake", same)).toBeNull();
    expect(() => first.gate.ask()).toThrow(LEFT_TEXT);
    expect(a.get().steps).toMatchObject([{ status: "stopped" }]);
    first.end();
    start(a, "Stake");
  });

  test("left after its last request: nothing was stopped, so nothing is said", () => {
    const a = createActions();
    const first = start(a);
    first.gate.ask();
    a.leave();
    first.gate.decided();
    first.end();
    expect(a.get().steps).toEqual([]);
  });

  test("another account or network in the wallet stops it before the request", () => {
    const a = createActions();
    let isSame = true;
    const first = start(a, "Deposit", () => isSame);
    first.gate.check();
    isSame = false;
    expect(() => first.gate.ask()).toThrow(WALLET_CHANGED_TEXT);
    expect(a.get().current?.isAsked).toBe(false);
  });

  test("a signed order that the relay may still send holds the lock for its time, or until it is known", async () => {
    const a = createActions();
    const first = start(a);
    first.endLater(30);
    expect(a.begin("Stake", same)).toBeNull();
    await new Promise((r) => setTimeout(r, 80));
    const second = start(a);
    second.endLater(60_000);
    second.end();
    start(a);
  });
});

describe("the list of transactions", () => {
  test("what was sent stays until it is decided, through a dismissal and many others", () => {
    const a = createActions();
    a.pushStep(step({ id: "sent", status: "unknown", hash: "0xab" }));
    // The relay gave no answer: there is no transaction to look for.
    a.pushStep(step({ id: "relay", status: "unknown" }));
    a.clearSteps();
    expect(a.get().steps.map((s) => s.id)).toEqual(["sent"]);
    for (let i = 0; i < 12; i++) a.pushStep(step({ id: `n${i}`, status: "confirmed", block: i }));
    expect(a.get().steps.map((s) => s.id)).toEqual([
      ...["sent", "n4", "n5", "n6", "n7", "n8", "n9", "n10", "n11"],
    ]);
    a.pushStep(step({ id: "sent", status: "confirmed", block: 20 }));
    a.clearSteps();
    expect(a.get().steps).toEqual([]);
  });

  test("a wallet that does not answer: after a while the row says what to do, an answer takes that away", async () => {
    const a = createActions(20);
    a.pushStep(step({ id: "silent" }));
    a.pushStep(step({ id: "quick" }));
    a.pushStep(step({ id: "quick", status: "sent", hash: "0xab" }));
    const errors = () => a.get().steps.map((s) => s.error);
    expect(errors()).toEqual([null, null]);
    await new Promise((r) => setTimeout(r, 60));
    expect(errors()).toEqual([SILENT_TEXT, null]);
    expect(a.get().steps[0]?.status).toBe("wallet");
    a.pushStep(step({ id: "silent", status: "sent", hash: "0xcd" }));
    expect(errors()).toEqual([null, null]);
  });

  test("what is under way stays when the rest is dismissed", () => {
    const a = createActions();
    a.pushStep(step({ id: "1", status: "confirmed", block: 7 }));
    a.pushStep(step({ id: "2", status: "sent" }));
    a.clearSteps();
    expect(a.get().steps.map((s) => s.id)).toEqual(["2"]);
    expect(a.get().ownBlock).toBe(7);
    a.pushStep(step({ id: "2", status: "confirmed", block: 6 }));
    expect(a.get().ownBlock).toBe(7);
    a.clearSteps();
    expect(a.get().steps).toEqual([]);
  });
});
