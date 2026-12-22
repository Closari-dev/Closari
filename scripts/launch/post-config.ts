// Is the deployment configured as the manifest says, and does nothing wait in the timelock (M8 spec §8.4)?
//
//   bun run launch:post-config [--budgets canary|launch] [--delay launch|final] [--manifest <path>]
//
// After the setup: no options. After the budgets were raised: --budgets launch. After the final delay: --delay final.
// The values are compared by contracts/test/fork/PostConfig.t.sol. The proposals are read here, from the timelock's events: a
// new delay does not reach a proposal made before it, so one that is left over from the setup could be executed at once, by
// anybody, for good.
import { safeErrorText, timelock } from "@closari/core";
import { type Address, getAbiItem, type Hex, type PublicClient } from "viem";
import { forgeTest } from "./forge.ts";
import { openDeployment } from "./open.ts";

const { timelockAbi, OPERATION } = timelock;
const PROPOSED = getAbiItem({ abi: timelockAbi, name: "Proposed" });

type Reader = Pick<PublicClient, "getLogs" | "readContract">;
/** Every proposal between two blocks. A provider that refuses a long range gets shorter ones. */
export async function proposedIds(
  client: Reader,
  address: Address,
  from: bigint,
  to: bigint,
): Promise<Hex[]> {
  const found: Hex[] = [];
  let span = to - from + 1n;
  for (let at = from; at <= to; ) {
    const end = at + span - 1n < to ? at + span - 1n : to;
    try {
      const logs = await client.getLogs({ address, event: PROPOSED, fromBlock: at, toBlock: end });
      for (const { args } of logs) if (args.id) found.push(args.id);
      at = end + 1n;
    } catch (e) {
      if (span === 1n) throw e;
      span = span / 4n || 1n;
    }
  }
  return [...new Set(found)];
}

export type Pending = { id: Hex; ready: bigint };
/** The proposals that somebody can still execute, now or later, as of block `to`. */
export async function pendingProposals(
  client: Reader,
  address: Address,
  from: bigint,
  to: bigint,
): Promise<Pending[]> {
  const pending: Pending[] = [];
  for (const id of await proposedIds(client, address, from, to)) {
    const read = { address, abi: timelockAbi, args: [id], blockNumber: to } as const;
    const state = await client.readContract({ ...read, functionName: "operationState" });
    if (state !== OPERATION.waiting && state !== OPERATION.ready) continue;
    pending.push({
      id,
      ready: await client.readContract({ ...read, functionName: "readyTimestamp" }),
    });
  }
  return pending;
}
export const pendingLine = ({ id, ready }: Pending): string =>
  `proposal ${id} is pending: anybody can execute it from ${new Date(Number(ready) * 1_000).toISOString()} on. ` +
  "The owner or the guardian multisig cancels it with Timelock.cancel(id)";

type Phase = { budgets: "canary" | "launch"; delay: "launch" | "final" };
export async function postConfig(
  manifest: string | undefined,
  phase: Phase,
  print: (line: string) => void,
): Promise<boolean> {
  const open = await openDeployment(manifest);
  const { client, deployment, block, url } = open;
  const pending = await pendingProposals(
    client,
    deployment.addresses.timelock,
    BigInt(deployment.block),
    block,
  );
  for (const p of pending) print(pendingLine(p));
  const env = { LAUNCH_BUDGETS: phase.budgets, LAUNCH_DELAY: phase.delay };
  const same = await forgeTest("test/fork/PostConfig.t.sol", open.recordFile, url, env, print);
  if (pending.length === 0) print("no proposal is pending");
  if (!same) print("a value differs from the manifest: see above");
  return same && pending.length === 0;
}

const USAGE =
  "usage: bun run launch:post-config [--budgets canary|launch] [--delay launch|final] [--manifest <path>]";
export function parsePhase(argv: readonly string[]): { manifest?: string; phase: Phase } | string {
  const phase: Phase = { budgets: "canary", delay: "launch" };
  let manifest: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    const [option, value] = [argv[i], argv[i + 1]];
    if (option === "--manifest" && value) manifest = value;
    else if (option === "--budgets" && (value === "canary" || value === "launch"))
      phase.budgets = value;
    else if (option === "--delay" && (value === "launch" || value === "final")) phase.delay = value;
    else return USAGE;
  }
  return { ...(manifest ? { manifest } : {}), phase };
}

if (import.meta.main) {
  const parsed = parsePhase(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(parsed);
    process.exitCode = 2;
  } else {
    try {
      const ok = await postConfig(parsed.manifest, parsed.phase, console.log);
      process.exitCode = ok ? 0 : 1;
    } catch (e) {
      const fromChain = typeof e === "object" && e !== null && "shortMessage" in e;
      console.error(fromChain ? safeErrorText(e) : (e as Error).message);
      process.exitCode = 1;
    }
  }
}
