// This build and this manifest against the real chain, in one read-only call, before anything is sent: the deploy, the views, the
// setup, a deposit, a listing and a trade (scripts/base/live-probe.ts). A wrong address of the stock tokens' factory would
// otherwise show only after the twelve transactions of the deploy, when launch:views makes the opening view.
import { faultsOf, type ProbeValues, probe } from "../base/live-probe.ts";
import type { CompleteManifest } from "./input.ts";

export function probeValues(m: CompleteManifest): ProbeValues {
  const { template, fees, bounties, pool, timelock } = m;
  return {
    stocks: Object.fromEntries(
      Object.entries(m.assets).map(
        ([ticker, { token, clFeed, tickPrice8, tieBandBps, volBps }]) => [
          ticker,
          {
            ...{ token, clFeed, tickPrice8, tieBandBps, volBps },
            budget: BigInt(m.canary.budgetAbove),
          },
        ],
      ),
    ),
    ...{ strikeBps: template.strikeBps, edgeBps: template.edgeBps },
    fees: [fees.launchPeriod.baseFeeBps, fees.rampMaxBps],
    bounties: [BigInt(bounties.close), BigInt(bounties.batch), BigInt(bounties.listing)],
    limits: [pool.limits.maxBudgetBps, pool.limits.maxReservedBps, pool.limits.exitFeeBps],
    ...{ delay: BigInt(timelock.launchDelaySeconds), opening: BigInt(pool.openingAmount) },
  };
}
/** Null when everything went through. `out` is the folder of the build that is sent. */
export async function liveProblem(
  url: string,
  m: CompleteManifest,
  out: string,
): Promise<string | null> {
  const faults = faultsOf(await probe(url, { values: probeValues(m), out }));
  return faults.length ? faults.slice(0, 3).join("; ") : null;
}
