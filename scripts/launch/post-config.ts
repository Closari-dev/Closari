// Is the deployment configured as the manifest says, does nothing wait in the timelock, and did nobody else change anything
// (M8 spec §8.4)?
//
//   bun run launch:post-config [--budgets canary|launch] [--delay launch|final] [--manifest <path>]
//
// After the setup: no options. After the budgets were raised: --budgets launch. After the final delay: --delay final.
// The values are compared by contracts/test/fork/PostConfig.t.sol. The proposals are read here, from the timelock's events:
// - One that is pending fails the check. A new delay does not reach a proposal made before it, so one that is left over from
//   the setup could be executed at once, by anybody, for good.
// - So does one that was executed and that no file of launch:batch had. It may have changed something that no list of values
//   covers, such as a stock token that this repository does not know. The ids of the files are kept beside the deploy's
//   record, in deployments/4663-proposals.json, which is committed with it.
import { existsSync, readFileSync } from "node:fs";
import { calendar, timelock } from "@closari/core";
import { type Address, getAbiItem, type Hex, type PublicClient } from "viem";
import { calendarPlan } from "./batch.ts";
import { notedPath } from "./files.ts";
import { forgeTest } from "./forge.ts";
import { openDeployment, readState, runCommand } from "./open.ts";
import { poolLines } from "./pool-level.ts";
import { writeJson } from "./predict.ts";
import { complain, say } from "./terminal.ts";

const { timelockAbi, OPERATION } = timelock;
const EVENTS = [
  getAbiItem({ abi: timelockAbi, name: "Proposed" }),
  getAbiItem({ abi: timelockAbi, name: "Executed" }),
] as const;

type Reader = Pick<PublicClient, "getLogs" | "readContract">;
export type Operation = { id: Hex; executionData: Hex };
/** The blocks of one request. 4663 has about 800,000 blocks a day: eight requests for each day since the deploy. */
export const LOG_SPAN = 100_000n;
/** Every proposal made and every one executed between two blocks. A provider that takes fewer blocks at once gets fewer. */
export async function operations(
  client: Reader,
  address: Address,
  from: bigint,
  to: bigint,
  print: (line: string) => void = () => {},
): Promise<{ proposed: Operation[]; executed: Operation[] }> {
  const found = { Proposed: new Map<Hex, Operation>(), Executed: new Map<Hex, Operation>() };
  let span = LOG_SPAN;
  for (let at = from; at <= to; ) {
    const end = at + span - 1n < to ? at + span - 1n : to;
    try {
      const logs = await client.getLogs({
        ...{ address, events: EVENTS, fromBlock: at, toBlock: end, strict: true },
      });
      for (const { eventName, args } of logs)
        found[eventName].set(args.id, { id: args.id, executionData: args.executionData });
      at = end + 1n;
    } catch (e) {
      if (span === 1n) throw e;
      span = span / 4n || 1n;
      const requests = (to - at) / span + 1n;
      print(`the RPC refused a search: now ${span} blocks at once, ${requests} requests at most`);
    }
  }
  return { proposed: [...found.Proposed.values()], executed: [...found.Executed.values()] };
}

export type Pending = { id: Hex; ready: bigint };
/** Those that somebody can still execute, now or later, as of `block`. */
export async function stillPending(
  client: Reader,
  address: Address,
  proposed: readonly Pick<Operation, "id">[],
  block: bigint,
): Promise<Pending[]> {
  const pending: Pending[] = [];
  for (const { id } of proposed) {
    const read = { address, abi: timelockAbi, args: [id], blockNumber: block } as const;
    const state = await client.readContract({ ...read, functionName: "operationState" });
    if (state !== OPERATION.waiting && state !== OPERATION.ready) continue;
    const ready = await client.readContract({ ...read, functionName: "readyTimestamp" });
    pending.push({ id, ready });
  }
  return pending;
}
export const pendingLine = ({ id, ready }: Pending): string =>
  `proposal ${id} is pending: anybody can execute it from ${new Date(Number(ready) * 1_000).toISOString()} on. ` +
  `If nobody can explain it: bun run launch:batch --cancel ${id}`;

/** A proposal that a file of launch:batch has. */
export type Noted = { id: Hex; step: string; manifestHash: Hex; words: string[] };
export const readNoted = (path: string): Noted[] =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Noted[]) : [];
export function noteProposal(path: string, noted: Noted): void {
  const others = readNoted(path).filter(({ id }) => id !== noted.id);
  writeJson(path, [...others, noted]);
}
/** Those that were executed and that no file had. */
export const strangers = (executed: readonly Operation[], noted: readonly Noted[]): Operation[] =>
  executed.filter(({ id }) => !noted.some((own) => own.id === id));

type Phase = { budgets: "canary" | "launch"; delay: "launch" | "final" };
export async function postConfig(
  manifest: string | undefined,
  phase: Phase,
  print: (line: string) => void,
): Promise<boolean> {
  const open = await openDeployment(manifest, print);
  const { client, deployment, block, url, recordPath, recordFile } = open;
  const { addresses } = deployment;
  const made = await operations(
    ...([client, addresses.timelock, BigInt(deployment.block), block, print] as const),
  );
  const pending = await stillPending(client, addresses.timelock, made.proposed, block);
  const noted = readNoted(notedPath(recordPath));
  const unknown = strangers(made.executed, noted);
  const stocks = Object.entries(open.manifest.assets).map(
    ([ticker, { token, clFeed }]) => [token, { ticker, feed: clFeed }] as const,
  );
  const known = { ...addresses, assets: new Map(stocks) };
  for (const { id, executionData } of unknown) {
    print(`proposal ${id} was executed, and no file of this checkout had it:`);
    const calls = timelock.callsOf(executionData)?.map((call) => timelock.inWords(call, known));
    for (const words of calls ?? ["CALLS THAT CANNOT BE READ"]) print(`   - ${words}`);
  }
  // A day with markets keeps its times for good: no correction can reach it, so it is told and does not count as wrong.
  const state = await readState(open, true);
  const days = state.config && calendarPlan(open.manifest, state.config, state.delay);
  for (const day of days?.locked ?? [])
    print(
      `NOTICE: the markets of ${calendar.isoOf(day)} were listed with other times than the calendar of this commit has, and keep them`,
    );
  const env = {
    ...{ LAUNCH_BUDGETS: phase.budgets, LAUNCH_DELAY: phase.delay },
    LAUNCH_OTHER_DAYS: (days?.locked ?? []).join(","),
  };
  const same = await forgeTest("test/fork/PostConfig.t.sol", recordFile, url, env, print);
  for (const line of await poolLines(open, state)) print(line);
  for (const line of verdict(same, made.executed.length, unknown.length, pending)) print(line);
  return same && pending.length === 0 && unknown.length === 0;
}

/** The closing lines: what is wrong comes last, a pending proposal at the very end, because somebody may have to hurry. */
export function verdict(
  same: boolean,
  executed: number,
  unknown: number,
  pending: readonly Pending[],
): string[] {
  const many = (n: number) => (n === 1 ? "1 PROPOSAL" : `${n} PROPOSALS`);
  const wrong = [
    ...(same ? [] : ["A VALUE DIFFERS FROM THE MANIFEST: see above"]),
    ...(unknown ? [`${many(unknown)} RAN THAT NO FILE OF THIS CHECKOUT HAD: see above`] : []),
    ...pending.map(
      ({ id, ready }, i) =>
        `${i === 0 ? `${many(pending.length)} PENDING: a` : "A"}nybody can execute ${id} from ` +
        `${new Date(Number(ready) * 1_000).toISOString()} on. If nobody can explain it: bun run launch:batch --cancel ${id}`,
    ),
  ];
  return [
    `proposals       ${executed} executed so far${unknown ? "" : ", each from a file of launch:batch"}`,
    ...(wrong.length ? wrong : ["everything is as the manifest says, and no proposal is pending"]),
  ];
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
    complain(parsed);
    process.exitCode = 2;
  } else await runCommand(() => postConfig(parsed.manifest, parsed.phase, say));
}
