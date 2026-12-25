// Is the deployment what the manifest says, before anything is set up (M8 spec §8.4)? `bun run launch:post-deploy [manifest]`,
// after launch:views. The checks are in contracts/test/fork/PostDeploy.t.sol. A check that skips has checked nothing, so it stops
// the launch: while a stock has no view, this ends with an error. Only staking may be missing, which says so and is left out.
import { forgeTest } from "./forge.ts";
import { type Open, openDeployment, runCommand } from "./open.ts";
import { viewFaults } from "./stock-views.ts";
import { say } from "./terminal.ts";

const TEST = "test/fork/PostDeploy.t.sol";
type Deployed = Pick<Open, "recordFile" | "url" | "client" | "deployment" | "tokens" | "block">;
/** Every stock has the view that our hub made for it, at the predicted address: by the hub's word and by the contracts' own check. */
export async function viewsAreThere(
  open: Deployed,
  print: (line: string) => void,
): Promise<boolean> {
  const faults = await viewFaults(open);
  for (const fault of faults) print(`STOP: ${fault}`);
  if (faults.length) return false;
  return forgeTest(TEST, open.recordFile, open.url, {}, print, { only: "test_views$" });
}

if (import.meta.main)
  await runCommand(async () => {
    const open = await openDeployment(process.argv[2], say);
    if (!(await viewsAreThere(open, say))) return false;
    return forgeTest(TEST, open.recordFile, open.url, {}, say, {
      maySkip: (why) => why.startsWith("staking is not live yet"),
    });
  });
