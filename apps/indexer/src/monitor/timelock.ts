// Watches the timelock (launch design §8.3). During the launch period its delay is one hour: a harmful proposal can only
// be cancelled if the guardian's signers hear of it at once.
import { calendar, marketFactoryAbi, timelock } from "@closari/core";
import { getState, setState, toAddress } from "@closari/db";
import { LIVE_CHAIN_ID, LogPager, rawGetLogs } from "@closari/service";
import { type Address, decodeEventLog, type Hex, type PublicClient } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import type { MonitorChain } from "./data.ts";
import { MonitorRun } from "./monitor.ts";

export type Proposal = {
  id: Hex;
  block: number;
  tx: Hex;
  /** When it can be executed, in unix seconds. */
  ready: bigint;
  /** Null: they cannot be read. */
  calls: timelock.TimelockCall[] | null;
};
export type TimelockChain = {
  address(): Promise<Address>;
  /** The proposals made in the blocks from `from` to the answer's `to`, which is `target` at most. */
  proposed(from: bigint, target: bigint): Promise<{ to: bigint; proposals: Proposal[] }>;
  /** At `block`, so a node that has not reached it fails instead of answering that it knows no such proposal. */
  state(
    ids: Hex[],
    block: bigint,
  ): Promise<{ delay: bigint; operations: { state: number; ready: bigint }[] }>;
};

const proposedEvent = timelock.timelockAbi.filter(
  (x) => x.type === "event" && x.name === "Proposed",
);

/** The factory names its timelock; it cannot change. */
export const timelockOf = (client: PublicClient, factory: Address) => (): Promise<Address> =>
  client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "timelock" });

export function rpcTimelockChain(
  client: PublicClient,
  find: () => Promise<Address>,
): TimelockChain {
  let known: Address | undefined;
  let pager: LogPager | undefined;
  const address = async () => {
    known ??= await find();
    return known;
  };
  return {
    address,
    async proposed(from, target) {
      pager ??= new LogPager({
        getLogs: rawGetLogs(client),
        filters: [{ name: "timelock", address: [await address()], events: proposedEvent as never }],
      });
      const page = await pager.page(from, target);
      const proposals = page.logs.map((l) => {
        const { args } = decodeEventLog({
          abi: timelock.timelockAbi,
          eventName: "Proposed",
          data: l.data,
          topics: l.topics,
        });
        return {
          id: args.id,
          block: Number(l.blockNumber),
          tx: l.transactionHash as Hex,
          ready: args.readyTimestamp,
          calls: timelock.callsOf(args.executionData),
        };
      });
      return { to: page.to, proposals };
    },
    async state(ids, blockNumber) {
      const at = { address: await address(), abi: timelock.timelockAbi, blockNumber } as const;
      const [delay, operations] = await Promise.all([
        client.readContract({ ...at, functionName: "minDelay" }),
        Promise.all(
          ids.map(async (id) => {
            const [state, ready] = await Promise.all([
              client.readContract({ ...at, functionName: "operationState", args: [id] }),
              client.readContract({ ...at, functionName: "readyTimestamp", args: [id] }),
            ]);
            return { state, ready };
          }),
        ),
      ]);
      return { delay, operations };
    },
  };
}

type Kept = { id: Hex; block: number; tx: Hex; ready: string; calls: timelock.Judged[] | null };
type Seen = {
  /** The newest block looked at. */
  scanned: number;
  /** The past was looked at up to the head once: every proposal found from then on is news. */
  caughtUp: boolean;
  /** Something was executed, so the setup is over. */
  executed: boolean;
  proposals: Kept[];
};
/** Written by a completed run only. After a failed one the next run looks at the same blocks again. */
export const STATE = "indexer.timelock";
/** Blocks that are looked at again on every run, ten minutes of Base: a node behind a load balancer can lag, and
 *  answers with no logs for blocks it does not have. */
export const OVERLAP = 3_000n;
const PAGES_PER_RUN = 20;

const iso = (seconds: bigint): string =>
  seconds < 8_640_000_000_000n ? new Date(Number(seconds) * 1_000).toISOString() : "never";
const suffix = (p: Kept) => `${p.id}:${p.ready}`;
const textsOf = (p: Kept) => p.calls?.map((x) => x.text) ?? null;

/** The stored position, when it can be one. A position from which no block up to the head would be read is none: the
 *  watch would complete its runs and see nothing. A node may be behind it by the overlap. */
function usable(seen: Seen, head: bigint): boolean {
  return Number.isSafeInteger(seen.scanned) && BigInt(seen.scanned) + 1n - OVERLAP <= head;
}
/** Builds before this one kept a call as its text alone. */
const withJudgement = (p: Kept): Kept => ({
  ...p,
  calls: p.calls?.map((x) => (typeof x === "string" ? { text: x, alarm: true } : x)) ?? null,
});

function proposedFinding(p: Kept): Finding {
  const at = iso(BigInt(p.ready));
  const what = p.calls
    ? timelock.summary(p.calls)
    : "ITS CALLS CANNOT BE READ. Decode them by hand before the time is up.";
  return {
    code: "timelockProposed",
    key: `timelockProposed:${suffix(p)}`,
    msg: `Timelock proposal, open to anyone's execution from ${at.slice(0, 16).replace("T", " ")} UTC: ${what}`,
    detail: { operation: p.id, executableAt: at, block: p.block, tx: p.tx, calls: textsOf(p) },
  };
}

const unexecutedFinding = (p: Kept): Finding => ({
  code: "timelockUnexecuted",
  key: `timelockUnexecuted:${suffix(p)}`,
  msg: `Anyone can execute a timelock proposal since ${iso(BigInt(p.ready)).slice(0, 16).replace("T", " ")} UTC, and nobody has executed or cancelled it: ${p.calls ? timelock.summary(p.calls, 2) : "ITS CALLS CANNOT BE READ."}`,
  detail: { operation: p.id, executableAt: iso(BigInt(p.ready)), calls: textsOf(p) },
});

/** The delay itself. Only on the live chain: a local chain's timelock never has one. */
function delayFindings(
  ix: IndexerCtx,
  delay: bigint,
  executed: boolean,
  now: number,
): { none: Finding | null; short: Finding | null } {
  if (ix.chainId !== LIVE_CHAIN_ID) return { none: null, short: null };
  if (delay === 0n)
    return {
      none: executed
        ? {
            code: "timelockNoDelay",
            key: "timelockNoDelay",
            msg: "The timelock has no delay: whoever controls the owner multisig can change any setting at once.",
          }
        : null,
      short: null,
    };
  const by = ix.cfg.timelockFinalDelayBy;
  const over = by && now >= calendar.etToUtcSeconds(calendar.isoOf(calendar.dayIdOf(by) + 1), 0, 0);
  if (delay >= BigInt(timelock.FINAL_DELAY_S) || (by && !over)) return { none: null, short: null };
  const is = `The timelock's delay is ${timelock.duration(delay)}`;
  return {
    none: null,
    short: {
      code: "timelockDelayShort",
      key: "timelockDelayShort",
      msg: by
        ? `${is}; the final one of 48 h was due by ${by}.`
        : `${is}, and TIMELOCK_FINAL_DELAY_BY does not say until when that is meant to be.`,
      detail: { delaySeconds: Number(delay), finalDelayBy: by ?? null },
    },
  };
}

async function contractsOf(ix: IndexerCtx, at: Address): Promise<timelock.TimelockContracts> {
  const rows = await ix.sql<{ token: Buffer; ticker: string; feed: Buffer }[]>`
    select token, ticker, cl_feed as feed from assets`;
  const assets = new Map(
    rows.map((r) => [toAddress(r.token), { ticker: r.ticker, feed: toAddress(r.feed) }]),
  );
  return { ...ix.contracts, timelock: at, assets };
}

/** On a loop of its own, and from the chain's head: ingestion can lag, or be halted, and nothing here may wait for it. */
export function timelockJob(chain: MonitorChain): Job {
  return {
    name: "monitor.timelock",
    everyMs: 15_000,
    ownLoop: true,
    async run(ix) {
      const tl = chain.timelock;
      if (!tl) return;
      const head = (chain.heads ? await chain.heads() : ix.heads).primary;
      if (head === 0n) return;
      const run = new MonitorRun(ix);
      await run.load();
      const start = ix.cfg.startBlock;
      const stored = await getState<Seen>(ix.sql, STATE);
      const reset = stored !== null && !usable(stored, head);
      const seen: Seen =
        stored && !reset
          ? { ...stored, proposals: stored.proposals.map(withJudgement) }
          : { scanned: Number(start) - 1, caughtUp: false, executed: false, proposals: [] };
      if (reset)
        await run.raise({
          code: "timelockWatchReset",
          key: "timelockWatchReset",
          msg: "The timelock watch's stored position was not one that this chain can have. The watch reads the past again; what was proposed and executed in the meantime is not told.",
          detail: { stored: String(stored.scanned), head: Number(head) },
        });
      else await run.resolve("timelockWatchReset");
      const news = seen.caughtUp;

      let from = BigInt(seen.scanned) + 1n - OVERLAP;
      if (from < start) from = start;
      for (let page = 0; page < PAGES_PER_RUN && from <= head; page++) {
        const { to, proposals } = await tl.proposed(from, head);
        for (const p of proposals) {
          const ready = String(p.ready);
          if (seen.proposals.some((k) => k.id === p.id && k.ready === ready && k.block === p.block))
            continue;
          const c = await contractsOf(ix, await tl.address());
          const kept = { ...p, ready, calls: p.calls?.map((x) => timelock.judged(x, c)) ?? null };
          seen.proposals.push(kept);
          // Before anything else can fail. It may be executed already: that is news too.
          const f = proposedFinding(kept);
          if (news) await run.raise(f);
        }
        from = to + 1n;
        seen.scanned = Math.max(seen.scanned, Number(to));
      }
      if (from > head) seen.caughtUp = true;

      // A proposal above the head just read is judged by a later run, and is open until then.
      const judged = seen.proposals.filter((p) => BigInt(p.block) <= head);
      const { delay, operations } = await tl.state(
        judged.map((p) => p.id),
        head,
      );
      const now = (await ix.reader.block(head)).timestamp;
      const pending = seen.proposals.filter((p) => {
        const op = operations[judged.indexOf(p)];
        if (!op) return true;
        // The id can have been proposed again: only the proposal with this time is this one.
        if (op.ready !== BigInt(p.ready)) return false;
        if (op.state === timelock.OPERATION.done) seen.executed = true;
        return op.state === timelock.OPERATION.waiting || op.state === timelock.OPERATION.ready;
      });
      await run.raiseAndSettle("timelockProposed:", pending.map(proposedFinding));
      await run.raiseAndSettle(
        "timelockUnexecuted:",
        pending.filter((p) => BigInt(p.ready) <= BigInt(now)).map(unexecutedFinding),
      );
      const { none, short } = delayFindings(ix, delay, seen.executed, now);
      await run.raiseAndSettle("timelockNoDelay", [none]);
      await run.raiseAndSettle("timelockDelayShort", [short]);
      // One that is over is kept while its blocks are looked at again, or it would be news a second time.
      seen.proposals = seen.proposals.filter(
        (p) => pending.includes(p) || BigInt(p.block) > BigInt(seen.scanned) - OVERLAP,
      );
      await setState(ix.sql, STATE, seen);
      ix.beat?.("timelock");
    },
  };
}
