import { aggregateDue, aggregateJob } from "../../src/aggregate.ts";
import type { IndexerCtx } from "../../src/context.ts";

/** Polls `check` until it returns true or `timeoutMs` passes; then fails with `what`. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** Runs the aggregate's job, as each tick does, until no refresh of price_1m is due. */
export const aggregateRefreshed = (ix: IndexerCtx): Promise<void> =>
  waitFor(
    async () => {
      if (!(await aggregateDue(ix.sql))) return true;
      await aggregateJob.run(ix);
      return false;
    },
    "price_1m to be refreshed",
    30_000,
  );
