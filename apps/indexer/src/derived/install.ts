import type { IndexerCtx } from "../context.ts";
import { reconcile } from "../reorg.ts";
import { actionsStep } from "./actions.ts";
import { poolStep, poolTickJob } from "./pool.ts";
import { positionCheckJob } from "./positions-check.ts";
import { refreshStep } from "./refresh.ts";

/** Derived steps run in this order inside each page transaction; the refresh comes last. */
export function installDerived(ix: IndexerCtx): void {
  ix.derive.push(actionsStep, poolStep, refreshStep);
  ix.beforeIngest.push(async (c) => {
    await reconcile(c);
  });
  ix.jobs.push(poolTickJob, positionCheckJob);
}
