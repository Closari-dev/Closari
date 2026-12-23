// Reads that must show the user's own transactions. After one is confirmed in block B, an answer from before B is not the
// end: it is asked for again until one is as new as B. The API's indexer is a block or more behind the chain, and an RPC
// can be answered by a node that is.

/** A value that holds everything up to `block`; null when that is not known. */
export type Dated<T> = { value: T; block: number | null };

/** The waits before another try, while the answers are too old or fail; the last one stays. */
export const AGAIN_MS: readonly number[] = [300, 700, 1_500, 3_000, 6_000, 12_000, 30_000];

export type Settled = {
  /** Reads now; during a read, once more after it. */
  reload(): void;
  /** The user's own transaction is in this block: nothing older will do from now on. */
  need(block: number): void;
  stop(): void;
};

type Opts<T> = {
  onValue(value: T, settled: boolean): void;
  onError(e: unknown): void;
  onOutdated(): void;
  /** The newest block that the source is known to have reached: the earliest too old answer is
   *  then asked for again without a wait. */
  known?: () => number;
  /** Reads again after this long, also when nothing happened. */
  everyMs?: number;
  setTimeout?: (run: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
};

/** Reads once at the start, then as said above. One read at a time, so an older answer never replaces a newer one. */
export function createSettled<T>(load: () => Promise<Dated<T>>, o: Opts<T>, least = 0): Settled {
  const setT = o.setTimeout ?? ((run, ms) => setTimeout(run, ms));
  const clearT = o.clearTimeout ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let needed = least;
  let have = 0;
  let tries = 0;
  let loading = false;
  let again = false;
  let stopped = false;
  let timer: unknown;

  const later = (ms: number) => {
    timer = setT(run, ms);
  };
  const next = (ok: boolean) => {
    loading = false;
    if (stopped) return;
    if (again) return run();
    if (ok && have >= needed) {
      tries = 0;
      if (o.everyMs) later(o.everyMs);
      return;
    }
    // At once only one time: a source may say for a while that it is there and still answer from before.
    const wait = AGAIN_MS[Math.min(tries, AGAIN_MS.length - 1)] as number;
    later(ok && tries === 0 && (o.known?.() ?? 0) >= needed ? 0 : wait);
    tries += 1;
  };
  function run(): void {
    if (stopped) return;
    if (timer !== undefined) clearT(timer);
    timer = undefined;
    if (loading) {
      again = true;
      return;
    }
    loading = true;
    again = false;
    load().then(
      (a) => {
        if (!stopped) {
          have = a.block ?? 0;
          o.onValue(a.value, have >= needed);
        }
        next(true);
      },
      (e: unknown) => {
        if (!stopped) o.onError(e);
        next(false);
      },
    );
  }

  run();
  return {
    reload: run,
    need(block) {
      if (block <= needed) return;
      needed = block;
      tries = 0;
      if (have >= needed) return;
      o.onOutdated();
      run();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearT(timer);
    },
  };
}
