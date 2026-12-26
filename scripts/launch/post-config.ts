// Is the deployment configured as the manifest says, does nothing wait in the timelock, and did nobody else change anything
// (M8 spec §8.4)?
//
//   bun run launch:post-config [--budgets canary|launch] [--delay launch|final] [--manifest <path>]
//
// After the setup: no options. After the budgets were raised: --budgets launch. The timelock's delay may be the one of the
// launch or the final one, and the output says which is in force; --delay takes only the one that it names.
// The values are compared by contracts/test/fork/PostConfig.t.sol. The proposals are read here, from the timelock's events:
// - One that is pending fails the check. A new delay does not reach a proposal made before it, so one that is left over from
//   the setup could be executed at once, by anybody, for good.
// - So does one that was executed and that no file of launch:batch had. It may have changed something that no list of values
//   covers, such as a stock token that this repository does not know. The ids of the files are kept beside the deploy's
//   record, in deployments/8453-proposals.json, which is committed with it.
import { existsSync, readFileSync } from "node:fs";
import { calendar, timelock } from "@closari/core";
import type { Hex } from "viem";
import { type ChainState, calendarPlan } from "./batch.ts";
import { capProblem, closedNotice } from "./deposit-cap.ts";
import { dueSoon } from "./due.ts";
import { notedPath } from "./files.ts";
import { forgeTest } from "./forge.ts";
import type { CompleteManifest } from "./input.ts";
import { type Open, openDeployment, readState, runCommand } from "./open.ts";
import { tokensProblem } from "./outside.ts";
import { poolLines } from "./pool-level.ts";
import { writeJson } from "./predict.ts";
import { type Operation, operations, type Pending, stillPending, wasResumed } from "./proposals.ts";
import { viewFaults } from "./stock-views.ts";
import { complain, say } from "./terminal.ts";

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

type Phase = { budgets: "canary" | "launch"; delay?: "launch" | "final" };
/** Which of the manifest's two delays is in force. The final one can come with the opening of the pool, or later. */
export function delayLine(delay: bigint, { timelock: t }: Pick<CompleteManifest, "timelock">) {
  const [launch, final] = [BigInt(t.launchDelaySeconds), BigInt(t.delaySeconds)];
  const [now, later] = [timelock.duration(delay), timelock.duration(final)];
  if (delay === final)
    return `delay           ${now}, the final one: every change by the owner waits that long`;
  return delay === launch
    ? `delay           ${now}, the one of the launch. ${later} have to follow by ${t.finalDelayBy} at the latest`
    : `delay           ${now}, AND THE MANIFEST HAS ${timelock.duration(launch)} AND ${later}`;
}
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
  const isFinal = state.delay === BigInt(open.manifest.timelock.delaySeconds);
  const env = {
    ...{ LAUNCH_BUDGETS: phase.budgets },
    LAUNCH_DELAY: phase.delay ?? (isFinal ? "final" : "launch"),
    LAUNCH_OTHER_DAYS: (days?.locked ?? []).join(","),
  };
  const [cap, wanted] = [state.pool.cap, BigInt(open.manifest.pool.depositCap)];
  const capFault = capProblem(cap, wanted);
  const views = await viewFaults(open);
  const checked = await forgeTest("test/fork/PostConfig.t.sol", recordFile, url, env, print);
  print(delayLine(state.delay, open.manifest));
  if (state.config) {
    const { fees, time } = state.config;
    for (const { text } of dueSoon(open.manifest, fees[0], state.delay, time))
      print(`NOTICE: ${text}`);
  }
  // A list that does not answer is no fault of the deployment, and this check has to work in an emergency.
  const list =
    open.mode === "live"
      ? await tokensProblem(open.tokens).catch(() => {
          print("NOTICE: Coinbase's list did not answer: the tokens were not compared with it");
          return null;
        })
      : null;
  if (list) print(`Coinbase's list: ${list}`);
  if (capFault) print(capFault);
  for (const fault of views) print(fault);
  const same = checked && !capFault && views.length === 0 && !list;
  const listing = await openTooEarly(open, state, print);
  if (pending.length === 0) for (const line of closedNotice(cap, wanted)) print(line);
  for (const line of await poolLines(open, state)) print(line);
  for (const line of verdict(same, made.executed.length, unknown.length, pending, listing))
    print(line);
  return same && pending.length === 0 && unknown.length === 0 && !listing;
}

/** Until the guardian's --resume listing has to be paused. Null when it is, or when that step is behind. */
async function openTooEarly(
  { client, deployment, block }: Open,
  { config }: ChainState,
  print: (line: string) => void,
): Promise<string | null> {
  if (!config || config.paused || config.hasListed) return null;
  const { factory } = deployment.addresses;
  if (await wasResumed(client, factory, BigInt(deployment.block), block, print)) return null;
  return "LISTING IS OPEN, AND THAT IS RIGHT ONLY AFTER STEP 7 (--resume): anybody can list a day now. The guardian pauses it at once: bun run launch:batch --guardian-start before the setup, --pause after it";
}

/** The closing lines: what is wrong comes last, a pending proposal at the very end, because somebody may have to hurry. */
export function verdict(
  same: boolean,
  executed: number,
  unknown: number,
  pending: readonly Pending[],
  listing: string | null = null,
): string[] {
  const many = (n: number) => (n === 1 ? "1 PROPOSAL" : `${n} PROPOSALS`);
  const wrong = [
    ...(same ? [] : ["A VALUE DIFFERS FROM THE MANIFEST: see above"]),
    ...(listing ? [listing] : []),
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
  const phase: Phase = { budgets: "canary" };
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
