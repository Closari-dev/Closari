// This build and this manifest on the real chain's state, before anything is sent: the deploy, the views, the setup, a deposit,
// a listed and settled day, in one request whose blocks the node throws away (scripts/base/live-probe.ts). A wrong address of
// the stock tokens' factory would otherwise show only after the twelve transactions of the deploy, when launch:views makes the
// opening view: forge cannot run the tokens.
import { type Outcome, probe, settingsOf, TX_GAS_MAX } from "../base/live-probe.ts";
import { type CompleteManifest, launchInput } from "./input.ts";

export const probeSettings = (m: CompleteManifest) => settingsOf(launchInput(m, "0x"));
/** What failed, or needs more gas than one transaction may use. No outcome at all is a fault as well. */
export function faultsOf(outcomes: readonly Outcome[]): string[] {
  if (outcomes.length === 0) return ["the node gave no answer"];
  return outcomes.flatMap(({ step, gas, fault }) => {
    if (fault) return [`${step.what}: ${fault}`];
    return gas > TX_GAS_MAX ? [`${step.what}: it needs ${gas} gas`] : [];
  });
}
/** Null when everything went through. `out` is the folder of the build that is sent. */
export async function liveProblem(
  url: string,
  m: CompleteManifest,
  out: string,
): Promise<string | null> {
  const faults = faultsOf((await probe(probeSettings(m), url, out)).outcomes);
  return faults.length ? faults.slice(0, 3).join("; ") : null;
}
