// Paces the reloads of something that the stream already keeps current on the screen: one now and then while messages
// come in, one after the last of them, none while the tab is hidden, and growing waits after a refusal (a 429 above all).

/** At most one reload in this time. The stream's own trades are on the chart at once. */
export const RELOAD_EVERY_MS = 15_000;
/** The waits after one failure, two in a row, and so on; the last one stays. */
export const RETRY_MS: readonly number[] = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000];

export type Pacer = {
  /** Something changed: load as soon as the pace allows. Any number of calls until then are one load. */
  ask(): void;
  /** The tab may have been shown again. */
  wake(): void;
  stop(): void;
};

type Opts = {
  hidden: () => boolean;
  now?: () => number;
  setTimeout?: (run: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
};

/** `load` rejects when it failed; it is then asked for again without a further `ask`. */
export function createPacer(load: () => Promise<unknown>, opts: Opts): Pacer {
  const now = opts.now ?? Date.now;
  const setT = opts.setTimeout ?? ((run, ms) => setTimeout(run, ms));
  const clearT = opts.clearTimeout ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let wanted = false;
  let loading = false;
  let stopped = false;
  let failures = 0;
  let notBefore = 0;
  let timer: unknown;

  const plan = () => {
    if (!wanted || loading || stopped || timer !== undefined || opts.hidden()) return;
    const wait = notBefore - now();
    if (wait > 0) timer = setT(due, wait);
    else run();
  };
  const due = () => {
    timer = undefined;
    plan();
  };
  const run = () => {
    wanted = false;
    loading = true;
    notBefore = now() + RELOAD_EVERY_MS;
    load()
      .then(
        () => {
          failures = 0;
        },
        () => {
          wanted = true;
          notBefore = now() + (RETRY_MS[Math.min(failures, RETRY_MS.length - 1)] as number);
          failures += 1;
        },
      )
      .then(() => {
        loading = false;
        plan();
      });
  };

  return {
    ask() {
      wanted = true;
      plan();
    },
    wake: plan,
    stop() {
      stopped = true;
      if (timer !== undefined) clearT(timer);
    },
  };
}
