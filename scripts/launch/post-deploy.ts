// Is the deployment what the manifest says, before anything is set up (M8 spec §8.4)? `bun run launch:post-deploy [manifest]`.
// The checks are in contracts/test/fork/PostDeploy.t.sol. Without staking, the one about it says so and is left out.
import { forgeTest } from "./forge.ts";
import { openDeployment, runCommand } from "./open.ts";
import { say } from "./terminal.ts";

if (import.meta.main)
  await runCommand(async () => {
    const { recordFile, url } = await openDeployment(process.argv[2], say);
    const path = "test/fork/PostDeploy.t.sol";
    return forgeTest(path, recordFile, url, {}, say, { maySkip: true });
  });
