// Runs the fork suites (contracts/test/fork) on a copy of Base and fails when one of them has checked nothing. Forge counts
// a skipped test as fine, so a node that is not set or another chain's would pass without a word.
//
//   RPC_8453=<url> [FORK_BLOCK_8453=<block>] bun run contracts:test:fork
//
// All suites look at one block, a few seconds behind the newest: the machines behind a public node do not all have the newest
// one. An older FORK_BLOCK_8453 needs an archive node.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { chain } from "@closari/core";
import { createPublicClient, http } from "viem";
import { hideUrl, safeErrorText } from "../../packages/core/scripts/safe-error.ts";

const CONTRACTS = join(import.meta.dir, "../../contracts");
/** Ten seconds of Base. */
const BEHIND = 50n;

/** The tests that may skip, each by its name and for its own reason alone. Any other skip is a failure. */
const NO_DEPLOYMENT = /^(deployments\/8453\.json|launch\/input\.json) is absent\b/;
const deployed = (suite: string, names: readonly string[]) =>
  names.map((name) => ({ suite, name, reason: NO_DEPLOYMENT }));
export const MAY_SKIP: readonly { suite: string; name: string; reason: RegExp }[] = [
  ...deployed("PostDeploy.t.sol", [
    "test_addressesFollowFromTheDeployers()",
    "test_chain()",
    "test_constants()",
    "test_delayIsOneOfTheThree()",
    "test_links()",
    "test_nothingIsConfiguredBeforeTheSetup()",
    "test_othersCannotDepositBeforeTheSetup()",
    "test_roles_deployerHoldsNone()",
    "test_staking()",
    "test_views()",
  ]),
  ...deployed("PostConfig.t.sol", [
    "test_everyValueIsTheManifests()",
    "test_showsThePool()",
    "test_theDelayIsThatOfThePhase()",
    "test_theDeployIsAsItWas()",
    "test_theMultisigsAreAsTheManifestSays()",
  ]),
  // Needs an archive node and a dataset: `bun run replay fork <id>` runs it.
  {
    suite: "ReplayFork.t.sol",
    name: "test_replay_writesEveryTokenDay()",
    reason: /^no archive RPC\b/,
  },
];

type Result = { status: "Success" | "Failure" | "Skipped"; reason?: string | null };
/** What `forge test --json` prints: by "test/fork/X.t.sol:Contract", then by test. */
export type ForgeResults = Record<string, { test_results: Record<string, Result> }>;

/** What is wrong with a run, one line each. `files`: the suites that have to be in it. */
export function forkProblems(results: ForgeResults, files: readonly string[]): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const [path, { test_results }] of Object.entries(results)) {
    const suite = path.slice(path.lastIndexOf("/") + 1).replace(/:.*$/, "");
    for (const [name, { status, reason }] of Object.entries(test_results)) {
      seen.add(suite);
      const why = reason ? `: ${reason}` : "";
      if (status === "Failure") problems.push(`${suite} ${name} FAILED${why}`);
      const isNamed = MAY_SKIP.some(
        (t) => t.suite === suite && t.name === name && t.reason.test(reason ?? ""),
      );
      if (status === "Skipped" && !isNamed)
        problems.push(`${suite} ${name} was SKIPPED and has checked nothing${why}`);
    }
  }
  for (const file of files) if (!seen.has(file)) problems.push(`${file} was not run`);
  return problems;
}

/** Forge prints notes around its JSON, which is one line. */
export function parseResults(stdout: string): ForgeResults {
  const line = stdout.split("\n").find((l) => l.startsWith("{"));
  if (!line) throw new Error("forge printed no results");
  return JSON.parse(line) as ForgeResults;
}

async function main(rpc: string): Promise<number> {
  const client = createPublicClient({ transport: http(rpc, { retryCount: 5 }) });
  const id = await client.getChainId();
  if (id !== chain.BASE.id) {
    console.error(`RPC_8453 is a node of chain ${id}, not of Base (${chain.BASE.id})`);
    return 1;
  }
  const block = process.env.FORK_BLOCK_8453 || String((await client.getBlockNumber()) - BEHIND);
  console.log(`fork suites on Base, block ${block}`);
  // Few at a time, and each request again when a public node refuses it.
  const args = ["test", "--match-path", "test/fork/*", "--json", "-j", "2"];
  const p = Bun.spawn(["forge", ...args], {
    cwd: CONTRACTS,
    env: { ...process.env, RPC_8453: rpc, FORK_BLOCK_8453: block },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  // Forge names the node's URL in an error, and it can hold a key.
  const clean = (text: string) => text.replaceAll(rpc, "<RPC_8453>");
  let results: ForgeResults;
  try {
    results = parseResults(out);
  } catch {
    console.error(clean(`${out}\n${err}`).trim());
    return 1;
  }
  const all = Object.values(results).flatMap((s) => Object.values(s.test_results));
  const count = (status: Result["status"]) => all.filter((t) => t.status === status).length;
  const files = readdirSync(join(CONTRACTS, "test/fork")).filter((f) => f.endsWith(".t.sol"));
  const problems = forkProblems(results, files);
  for (const problem of problems) console.error(clean(problem));
  console.log(
    `${count("Success")} passed, ${count("Failure")} failed, ${count("Skipped")} skipped (${MAY_SKIP.length} may, for want of a deployment or an archive node)`,
  );
  return problems.length || count("Success") === 0 ? 1 : 0;
}

if (import.meta.main) {
  const rpc = process.env.RPC_8453;
  if (!rpc) {
    console.error("RPC_8453 is not set: the fork suites would check nothing");
    process.exit(1);
  }
  hideUrl(rpc);
  try {
    process.exit(await main(rpc));
  } catch (e) {
    console.error(`fork suites failed to start: ${safeErrorText(e)}`);
    process.exit(1);
  }
}
