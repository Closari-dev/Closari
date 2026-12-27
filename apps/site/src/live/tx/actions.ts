// One action at a time, for the whole app. An action can wait long for a node, and its page or dialog can be gone by then. Two
// rules keep it from asking the wallet for something that nobody waits for any more, or twice:
//  - before every request to the wallet it asks `gate.ask()`, which stops it when its page was left, its dialog was closed, or
//    the wallet has another account or network now;
//  - once the wallet was asked, nothing here cuts it off: it keeps the lock and its row in the list until it is decided.
import { stepId, type TxStep } from "./send.ts";

export const LEFT_TEXT =
  "Stopped, because you left the page or closed the order. Your wallet was not asked for it.";
export const WALLET_CHANGED_TEXT =
  "Stopped, because the account or the network in your wallet has changed. Check the account at the top of the page, then start again.";

export class Stopped extends Error {
  constructor(readonly why: "left" | "wallet") {
    super(why === "left" ? LEFT_TEXT : WALLET_CHANGED_TEXT);
    this.name = "Stopped";
  }
}

export type Gate = {
  /** Throws Stopped when the action may not go on to another request. */
  check(): void;
  /** The same, right before a request to the wallet; from here on the action is not cut off. */
  ask(): void;
  /** The request was refused, or what it sent is confirmed. */
  decided(): void;
};

export type Action = {
  gate: Gate;
  /** Its page or dialog is gone. */
  leave(): void;
  /** It is over: the next one can start. */
  end(): void;
  /** It is over here, but what was signed can still be filled: the next one starts after this long, or after `end`. */
  endLater(ms: number): void;
};
/** The action that holds the lock. */
export type Current = { label: string; isAsked: boolean };
export type ActionsState = {
  steps: readonly TxStep[];
  /** The newest block with a confirmed transaction of this page; 0 before any. */
  ownBlock: number;
  current: Current | null;
};

const MAX_STEPS = 8;
/** A wallet can lose a request, or show it nowhere: after this long without an answer the row says what to do. */
const SILENT_MS = 60_000;
export const SILENT_TEXT = "Nothing in your wallet? Check its activity, then reload.";
/** Under way: it stays in the list. So does what was sent and is not decided, however long that takes (send.ts). */
export const isOpenStep = (s: TxStep) =>
  s.status === "wallet" || s.status === "sent" || (s.status === "unknown" && s.hash !== null);

export const otherActionText = (c: Current): string =>
  `Another action is still open: ${c.label}. ${
    c.isAsked
      ? "Confirm or reject it in your wallet, or wait for its confirmation."
      : "Wait until it is done."
  }`;

export type Actions = ReturnType<typeof createActions>;

export function createActions(silentMs = SILENT_MS) {
  let state: ActionsState = { steps: [], ownBlock: 0, current: null };
  const subs = new Set<() => void>();
  const set = (patch: Partial<ActionsState>) => {
    state = { ...state, ...patch };
    for (const fn of [...subs]) fn();
  };
  let held: Action | null = null;

  const pushStep = (s: TxStep) => {
    const i = state.steps.findIndex((p) => p.id === s.id);
    const all = i < 0 ? [...state.steps, s] : state.steps.map((p, j) => (j === i ? s : p));
    const isOld = (_: TxStep, j: number) => j < all.length - MAX_STEPS;
    const steps = all.filter((p, j) => isOpenStep(p) || !isOld(p, j));
    const isNewer = s.status === "confirmed" && s.block !== null && s.block > state.ownBlock;
    if (s.status === "wallet" && s.error === null)
      setTimeout(() => {
        if (state.steps.includes(s)) pushStep({ ...s, error: SILENT_TEXT });
      }, silentMs);
    set({
      steps,
      ...(isNewer ? { ownBlock: s.block as number } : {}),
    });
  };

  /** Null while another action holds the lock. `isSameWallet`: the wallet still has the account and network it began with. */
  function begin(label: string, isSameWallet: () => boolean): Action | null {
    if (held) return null;
    let isGone = false;
    let isTold = false;
    let asks = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const mine = (isAsked: boolean) => {
      if (held === action) set({ current: { label, isAsked } });
    };
    const tell = () => {
      if (isTold) return;
      isTold = true;
      pushStep({
        id: stepId(label),
        label,
        hash: null,
        status: "stopped",
        block: null,
        error: LEFT_TEXT,
      });
    };
    const check = () => {
      if (isGone) {
        tell();
        throw new Stopped("left");
      }
      if (!isSameWallet()) throw new Stopped("wallet");
    };
    const action: Action = {
      gate: {
        check,
        ask() {
          check();
          asks += 1;
          mine(true);
        },
        decided: () => mine(false),
      },
      leave() {
        if (isGone || held !== action) return;
        isGone = true;
        // Nothing was asked of the wallet yet, and nothing will be: the next action need not wait for this one's reads. After
        // a first request (an approval) it may be over already, so the next `check` decides.
        if (asks > 0) return;
        tell();
        action.end();
      },
      end() {
        clearTimeout(timer);
        if (held !== action) return;
        held = null;
        set({ current: null });
      },
      endLater(ms) {
        if (held === action) timer = setTimeout(action.end, ms);
      },
    };
    held = action;
    mine(false);
    return action;
  }

  return {
    get: () => state,
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => void subs.delete(fn);
    },
    begin,
    /** The page of the action that holds the lock is gone. */
    leave: () => held?.leave(),
    pushStep,
    /** What is still open stays in the list. */
    clearSteps: () => set({ steps: state.steps.filter(isOpenStep) }),
  };
}
