import { aggregateJob } from "../aggregate.ts";
import type { IndexerCtx } from "../context.ts";
import { bundleJob } from "../proofs/job.ts";
import { reconcile } from "../reorg.ts";
import { actionsStep } from "./actions.ts";
import { poolStep, poolTickJob } from "./pool.ts";
import { positionCheckJob } from "./positions-check.ts";
import { refreshStep } from "./refresh.ts";

/** Derived steps run in this order inside each page transaction; the refresh comes last. */
export function installDerived(ix: IndexerCtx): void {
  ix.derive.push(actionsStep, poolStep, refreshStep);
  // A reorg repair that met a chain still moving writes nothing; ingesting on top of the old cursor would be wrong.
  ix.beforeIngest.push(async (c) => ((await reconcile(c)) === "retry" ? "skip" : undefined));
  ix.jobs.push(aggregateJob, poolTickJob, positionCheckJob, bundleJob);
}
