// Collects a dataset from a chain (M8 spec §6.2): the blocks of every day, every Chainlink round of the window through
// the proxies, and the token states at the days' blocks. Everything it reads goes through a Chain, so that tests can
// give it a made-up one.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type proof, settlement } from "@closari/core";
import { type ChainInfo, ROBINHOOD } from "./chains.ts";
import {
  type BlockRef,
  type Dataset,
  type DayBlocks,
  FORMAT,
  type TokenDay,
  type WalkedPhase,
} from "./types.ts";
import { type DatasetSession, sessionsForWindow, type Window } from "./window.ts";

const { aggRoundOf, phaseOf, roundIdOf, SETTLE_DELAY, SETTLE_WINDOW } = settlement;
type Address = `0x${string}`;
type Round = settlement.Round;

/** Our own words, with no URL in them: safeErrorText prints them. Of any other error it prints little. */
export class CollectError extends Error {
  readonly shortMessage: string;
  constructor(message: string) {
    super(message);
    this.shortMessage = message;
  }
}

/** Production lists the next day about 6 to 10 minutes after the bell of the day before. */
export const LISTED_AFTER = 420;
/** Reads in one call: rounds of a page, or probes of a search. */
export const PAGE = 100;

export type Asset = {
  ticker: string;
  token: Address;
  feed: Address;
  tickPrice8: string;
  tieBandBps: number;
};
export type State = { token: proof.TokenState; latest: bigint };
export type Chain = {
  header: (block: number | "latest") => Promise<BlockRef>;
  /** Each proxy's latest round id now. */
  latestRounds: (feeds: Address[]) => Promise<bigint[]>;
  /** null for a round that was never written. */
  rounds: (feed: Address, ids: bigint[]) => Promise<(Round | null)[]>;
  /** Every token and its proxy's latest round id at the end of a past block; null when no archive RPC is there. */
  states: ((block: number, assets: Asset[]) => Promise<State[]>) | null;
};

// ------------------------------------------------------------------ what was read before

/** Finished reads by key, kept in a file over all runs. Values must be plain JSON. */
export type Cache = {
  get: <T>(key: string) => T | undefined;
  put: (key: string, value: unknown) => void;
  /** The known value, or the one `read` gives, which is then kept. */
  once: <T>(key: string, read: () => Promise<T>) => Promise<T>;
};

/** One line for each finished read, appended at once. A line that an interruption cut off is dropped and read again. */
export function openCache(file: string): Cache {
  const known = new Map<string, unknown>();
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n").slice(0, -1); // what follows the last newline is empty or cut off
  for (const line of lines) {
    const [key, value] = JSON.parse(line) as [string, unknown];
    known.set(key, value);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => `${l}\n`).join(""));
  const get = <T>(key: string) => known.get(key) as T | undefined;
  const put = (key: string, value: unknown) => {
    appendFileSync(file, `${JSON.stringify([key, value])}\n`);
    known.set(key, value);
  };
  const once = async <T>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!known.has(key)) put(key, await read());
    return known.get(key) as T;
  };
  return { get, put, once };
}

// ------------------------------------------------------------------ blocks

/** The last block stamped `ts` or earlier, given one that is (`lo`) and one that is not (`hi`). The chain writes several
 *  blocks in a second: after the last one of a second, every round with that updatedAt is there. */
export async function lastBlockAt(
  header: Chain["header"],
  ts: number,
  lo: BlockRef,
  hi: BlockRef,
): Promise<BlockRef> {
  if (lo.ts > ts || hi.ts <= ts) throw new CollectError(`no block search for ${ts} from here`);
  let [a, b] = [lo, hi];
  for (let probe = 0; b.block - a.block > 1; probe++) {
    const width = b.block - a.block;
    // Blocks come at a nearly even pace: guess the place, and probe a little to each side of it in turn. The bracket
    // then closes from both ends. Every fifth probe halves it, whatever the pace.
    const even = a.block + ((ts + 1 - a.ts) / (b.ts - a.ts)) * width;
    const margin = (probe % 2 === 0 ? -1 : 1) * Math.sqrt(width);
    const guess = Math.round(probe % 5 === 4 ? a.block + width / 2 : even + margin);
    const next = await header(Math.min(Math.max(guess, a.block + 1), b.block - 1));
    if (next.ts <= ts) a = next;
    else b = next;
  }
  return a;
}

async function dayBlocks(
  { header }: Chain,
  { once }: Cache,
  sessions: readonly DatasetSession[],
  head: BlockRef,
  blocksPerSecond: number,
): Promise<DayBlocks[]> {
  let lo: BlockRef | null = null;
  const at = async (ts: number): Promise<BlockRef> => {
    const from: BlockRef = lo ?? (await once("block 1", () => header(1)));
    lo = await once(`last block at ${ts}`, async () => {
      // No chain writes faster than that, so this block is later than `ts`, and the pace up to it is nearly even.
      const far = from.block + (Math.max(ts - from.ts, 0) + 2) * blocksPerSecond;
      const near = from.block > 1 && far < head.block ? await header(far) : head;
      return lastBlockAt(header, ts, from, near.ts > ts ? near : head);
    });
    return lo;
  };
  const out: DayBlocks[] = [];
  for (const [i, { iso, closeTs, listed }] of sessions.entries()) {
    if (!listed) continue;
    const before = sessions[i - 1] as DatasetSession;
    const listing = await at(before.closeTs + LISTED_AFTER);
    // The contract settles from closeTs + 301. When that second has no block, the next block says which one does.
    const opens = closeTs + SETTLE_DELAY + 1;
    let settle = await at(opens);
    if (settle.ts < opens) {
      const after = settle.block + 1;
      settle = await at((await once(`block ${after}`, () => header(after))).ts);
    }
    out.push({ iso, listing, settlement: settle });
  }
  return out;
}

// ------------------------------------------------------------------ rounds

/** The largest n from `lo` to `hi` with `holds`, which holds for `lo` (or lo is 0) and for every n up to some point. */
async function largest(
  lo: number,
  hi: number,
  holds: (ns: number[]) => Promise<boolean[]>,
): Promise<number> {
  let [a, b] = [lo, hi];
  while (a < b) {
    const count = Math.min(PAGE, b - a);
    const probes = Array.from(
      { length: count },
      (_, i) => a + Math.ceil(((b - a) * (i + 1)) / count),
    );
    const answers = await holds(probes);
    const good = answers.indexOf(false) < 0 ? count : answers.indexOf(false);
    if (answers.lastIndexOf(true) >= good)
      throw new CollectError("rounds that are not in time order");
    b = good === count ? b : (probes[good] as number) - 1;
    a = good === 0 ? a : (probes[good - 1] as number);
  }
  return a;
}

type Row = { roundId: string; answer: string; startedAt: number; updatedAt: number };
const toRow = (r: Round): Row => ({ ...r, roundId: String(r.roundId), answer: String(r.answer) });
const fromRow = (r: Row): Round => ({ ...r, roundId: BigInt(r.roundId), answer: BigInt(r.answer) });

/** One phase of one feed: its opening round, and every round written from `from` to `to` (both included). */
async function walkPhase(
  chain: Chain,
  { once }: Cache,
  feed: Address,
  phase: number,
  lastRound: number | null,
  [from, to]: [number, number],
): Promise<{ walked: WalkedPhase; rounds: Round[] }> {
  const ids = (ns: number[]) => ns.map((n) => roundIdOf(BigInt(phase), BigInt(n)));
  const times = async (ns: number[]) =>
    (await chain.rounds(feed, ids(ns))).map((r) => r?.updatedAt ?? null);
  const walked = await once(
    `walk ${feed} ${phase} ${from} ${to}`,
    async (): Promise<WalkedPhase> => {
      // The proxy tells the last round of its current phase only. An older phase is searched for its last written one.
      const written = async (ns: number[]) => (await times(ns)).map((t) => t !== null);
      const last = lastRound ?? (await largest(0, 2 ** 32, written));
      if (last === 0) throw new CollectError(`phase ${phase} of ${feed} has no round`);
      const until = (limit: number) => async (ns: number[]) =>
        (await times(ns)).map((t) => t !== null && t < limit);
      const older = await largest(0, last, until(from));
      const end = await largest(older, last, until(to + 1));
      const edges = await times([Math.max(older, 1), end + 1]);
      const collected: [number, number] | null = end > older ? [older + 1, end] : null;
      return {
        phase,
        rounds: collected,
        before: older === 0 ? null : (edges[0] ?? null),
        after: edges[1] ?? null,
      };
    },
  );
  const read = (ns: number[]) =>
    once(`rounds ${feed} ${phase} ${ns[0]} ${ns.at(-1)}`, async () =>
      (await chain.rounds(feed, ids(ns))).map((r, i) => {
        if (r === null)
          throw new CollectError(`round ${ns[i]} of phase ${phase} of ${feed} is missing`);
        return toRow(r);
      }),
    );
  const rows: Row[] = [];
  const [first, end] = walked.rounds ?? [2, 1];
  if (first > 1) rows.push(...(await read([1])));
  for (let n = first; n <= end; n += PAGE)
    rows.push(
      ...(await read(Array.from({ length: Math.min(PAGE, end - n + 1) }, (_, i) => n + i))),
    );
  return { walked, rounds: rows.map(fromRow) };
}

// ------------------------------------------------------------------ token states

type StateRow = {
  uiMultiplier: string;
  newUIMultiplier: string;
  effectiveAt: string;
  oraclePaused: boolean;
  latest: string;
};

/** Every asset's state at every block, by "<block> <ticker>": one call per block, for the assets not known yet. */
async function readStates(
  { states }: Chain,
  cache: Cache,
  blocks: readonly BlockRef[],
  assets: readonly Asset[],
): Promise<Map<string, State>> {
  const out = new Map<string, State>();
  if (!states) return out;
  for (const { block } of blocks) {
    const key = (a: Asset) => `state ${block} ${a.token} ${a.feed}`;
    const missing = assets.filter((a) => cache.get(key(a)) === undefined);
    const read = missing.length > 0 ? await states(block, missing) : [];
    for (const [i, a] of missing.entries()) {
      const { token, latest } = read[i] as State;
      cache.put(key(a), {
        uiMultiplier: String(token.uiMultiplier),
        newUIMultiplier: String(token.newUIMultiplier),
        effectiveAt: String(token.effectiveAt),
        oraclePaused: token.oraclePaused,
        latest: String(latest),
      } satisfies StateRow);
    }
    for (const a of assets) {
      const s = cache.get<StateRow>(key(a)) as StateRow;
      const token = {
        uiMultiplier: BigInt(s.uiMultiplier),
        newUIMultiplier: BigInt(s.newUIMultiplier),
        effectiveAt: BigInt(s.effectiveAt),
        oraclePaused: s.oraclePaused,
      };
      out.set(`${block} ${a.ticker}`, { token, latest: BigInt(s.latest) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ the whole dataset

export async function collect(o: {
  chain: Chain;
  info?: ChainInfo;
  window: Window;
  assets: Asset[];
  cache: Cache;
  log: (line: string) => void;
}): Promise<Dataset> {
  const { chain, info = ROBINHOOD, window, assets, cache, log } = o;
  const sessions = sessionsForWindow(window);
  const roundsFrom = (sessions[0] as DatasetSession).openTs;
  const lastBell = (sessions.at(-1) as DatasetSession).closeTs;
  const head = await chain.header("latest");
  if (head.ts <= lastBell + SETTLE_WINDOW)
    throw new CollectError(`the settle window of ${window.end} is not over yet`);

  const blocks = await dayBlocks(chain, cache, sessions, head, info.blocksPerSecond);
  log(`blocks of ${blocks.length} days`);
  const roundsTo = (blocks.at(-1) as DayBlocks).settlement.ts;

  const latest = await chain.latestRounds(assets.map((a) => a.feed));
  const rounds: Dataset["rounds"] = {};
  const walked: Record<string, WalkedPhase[]> = {};
  for (const [i, { ticker, feed }] of assets.entries()) {
    const id = latest[i] as bigint;
    const current = Number(phaseOf(id));
    const own: Round[] = [];
    walked[ticker] = [];
    for (let phase = 1; phase <= current; phase++) {
      const last = phase === current ? Number(aggRoundOf(id)) : null;
      const p = await walkPhase(chain, cache, feed, phase, last, [roundsFrom, roundsTo]);
      if ((p.rounds[0] as Round).updatedAt > roundsTo) break; // a phase that opened after the window
      walked[ticker]?.push(p.walked);
      own.push(...p.rounds);
    }
    rounds[ticker] = own;
    log(`${ticker}: ${own.length} rounds in ${walked[ticker]?.length} phases`);
  }

  const states = await readStates(
    chain,
    cache,
    blocks.flatMap((b) => [b.listing, b.settlement]),
    assets,
  );
  log(chain.states ? `token states in ${blocks.length * 2} blocks` : "token states not read");
  const tokenDay = (ticker: string, { iso, listing, settlement: settle }: DayBlocks): TokenDay => {
    const at = (b: BlockRef) => states.get(`${b.block} ${ticker}`);
    const [x, y] = [at(listing), at(settle)];
    if (!x || !y) return { iso, listing: "unknown", settlement: "unknown" };
    const latestRounds = { listing: String(x.latest), settlement: String(y.latest) };
    return { iso, listing: x.token, settlement: y.token, latestRounds };
  };
  return {
    manifest: {
      format: FORMAT,
      ...(info.id === ROBINHOOD.id ? {} : { chain: info.id }),
      window: { end: window.end, days: window.days.length, roundsFrom },
      tickers: assets.map(({ ticker, tickPrice8, tieBandBps, token, feed }) => ({
        ticker,
        tickPrice8,
        tieBandBps,
        token,
        feed,
      })),
      sources: {
        sessions: "@closari/core calendar",
        chainlink: `getRoundData through each feed's proxy on chain ${info.id}`,
        tokens: !chain.states
          ? "not read"
          : info.registry === null
            ? "eth_call at the end of the blocks in blocks.json"
            : `eth_call at the end of the blocks in blocks.json: the multiplier from the token, the pause from the issuer's registry ${info.registry}. A token that could not announce a change yet is written as one without an announced change`,
        blocks: `the last block stamped at most ${LISTED_AFTER} s after the bell before (listing), and the last one of the earliest second with a block from ${SETTLE_DELAY + 1} s after the bell (settlement)`,
      },
      collectorVersion: "collect-1",
      rpcKind: chain.states ? "archive" : "current",
      walked,
    },
    sessions,
    blocks,
    rounds,
    tokens: Object.fromEntries(
      assets.map(({ ticker }) => [ticker, blocks.map((b) => tokenDay(ticker, b))]),
    ),
  };
}
