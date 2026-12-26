// D10 (Chainlink settlement spec §13.2): for each launch asset, the proxy has 8 decimals, its description names the
// ticker, no access controller is set, it has the EACAggregatorProxy shape the allow-list requires (phaseId() and
// aggregator() non-zero, phaseAggregators(phaseId()) == aggregator(); C16), its current aggregator agrees with it (the
// same latest round, phase prefix removed, and answer), and its latest answer is positive, fits int64 and passes the
// listing scale guard (20 to 1,000,000 ticks, spec §8) and, when a closes file from the replay dataset is given, lies
// within a factor of 2 of that last close. Failing any check blocks launch. Base's aggregators answer an account and refuse
// other contracts: reported, not a failure, since Closari reads only through the proxy.
//
// The proxy must also be a standard one (spec §4.1, C31). Chainlink's DualAggregator serves two proxies and
// holds the address of its SVR proxy as an immutable in its runtime code; it hides new rounds from that proxy until its
// cutoff time has passed. A configured proxy whose own address is in its aggregator's code is that SVR proxy: a failure.
//
// The stocks are all of contracts/config/assets.8453.json: the launch's and the ones that join later, each with its own step.
//
// Usage: RPC_8453=<url> bun run --cwd packages/core feed-check [--closes <file>]
// where the file maps tickers to their last close in token terms, 8 decimals: { "NVDA": "18812000000", ... }.
//
// It also pins two facts the close rule relies on (spec §4.1, §4.2), per feed: the latest round's `updatedAt` is the
// timestamp of the block that wrote it (its AnswerUpdated event sits in a block stamped exactly `updatedAt`) and the
// rounds before it are in time order; and, when the proxy is past phase 1, the previous phase still answers through
// the proxy (an unknown round of that phase gives zeros or a revert, which the script reports).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  createPublicClient,
  type Hex,
  http,
  type PublicClient,
  parseAbi,
  parseAbiItem,
} from "viem";
import { BASE } from "../src/chain.ts";
import { isRevert } from "../src/proof/reader.ts";
import { hideUrl, safeErrorText } from "./safe-error.ts";

/** 0.50 USD, the strike step of most stocks. The command takes each stock's own. */
export const LAUNCH_TICK_PRICE8 = 50_000_000n;

const INT64_MAX = (1n << 63n) - 1n;
const MASK64 = (1n << 64n) - 1n;

export const PROXY_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function accessController() view returns (address)",
  "function aggregator() view returns (address)",
  "function phaseId() view returns (uint16)",
  "function phaseAggregators(uint16 phaseId) view returns (address)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** Emitted by OCR and OCR2 aggregators with `updatedAt = block.timestamp`; `roundId` is the aggregator's own id. */
export const ANSWER_UPDATED = parseAbiItem(
  "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)",
);

export type FeedFacts = {
  decimals: number;
  description: string;
  accessController: Address;
  aggregator: Address;
  phaseId: number;
  /** phaseAggregators(phaseId()) */
  phaseAggregator: Address;
  /** The proxy's latest round id, (phase << 64) | aggregator round. */
  roundId: bigint;
  answer: bigint;
  updatedAt: number;
  /** The current aggregator's own latest round, read directly at the same block; null when that read reverts. */
  aggregatorLatest: { roundId: bigint; answer: bigint } | null;
  /** The current aggregator's runtime code at the same block; undefined when the address has none. */
  aggregatorCode: Hex | undefined;
};

export type FeedCheck = {
  ticker: string;
  feed: Address;
  problems: string[];
  notMeasured: string[];
  notes: string[];
};

const ZERO = "0x0000000000000000000000000000000000000000";

/** phaseId() and aggregator() non-zero, and phaseAggregators(phaseId()) is aggregator(): what setAsset requires. */
function shapeProblem(f: FeedFacts): string | undefined {
  if (f.phaseId === 0) return "phaseId() is 0 (not the proxy shape)";
  if (f.aggregator.toLowerCase() === ZERO) return "aggregator() is zero (not the proxy shape)";
  if (f.phaseAggregator.toLowerCase() !== f.aggregator.toLowerCase())
    return `phaseAggregators(${f.phaseId}) is ${f.phaseAggregator}, aggregator() is ${f.aggregator} (not the proxy shape)`;
  return undefined;
}

/** True when `code` holds `a`: solc writes an address immutable into the runtime code as a 32-byte word. */
const codeHolds = (code: Hex, a: Address): boolean =>
  code.toLowerCase().includes(a.slice(2).toLowerCase());

export function checkFeed(
  ticker: string,
  feed: Address,
  f: FeedFacts,
  close8?: bigint,
  tickPrice8: bigint = LAUNCH_TICK_PRICE8,
): FeedCheck {
  const problems: string[] = [];
  const notMeasured: string[] = [];
  const notes: string[] = [];
  if (f.decimals !== 8) problems.push(`decimals ${f.decimals}, expected 8`);
  if (f.description !== `Coinbase ${ticker}` && f.description !== `Coinbase ${ticker} / USD`)
    problems.push(`description "${f.description}" does not name ${ticker}`);
  if (f.accessController.toLowerCase() !== ZERO)
    problems.push(`access controller ${f.accessController} is set`);
  const shape = shapeProblem(f);
  if (shape) problems.push(shape);
  if (f.aggregatorCode === undefined) problems.push(`aggregator ${f.aggregator} has no code`);
  else if (codeHolds(f.aggregatorCode, feed))
    problems.push(
      `this proxy is the SVR proxy of its aggregator ${f.aggregator}: a new round stays hidden from it until the aggregator's cutoff has passed; use the feed's standard proxy (spec §4.1, C31)`,
    );
  else notes.push("standard proxy: its aggregator's code does not hold this proxy's address");
  if (f.aggregatorLatest === null) {
    notes.push("aggregator direct reads: closed (Closari reads through the proxy)");
    notMeasured.push("the aggregator's latest round against the proxy's (its direct read reverts)");
  } else {
    notes.push("aggregator direct reads: open (Closari reads through the proxy)");
    const own = f.roundId & MASK64;
    if (f.aggregatorLatest.roundId !== own || f.aggregatorLatest.answer !== f.answer)
      problems.push(
        `aggregator latest round ${f.aggregatorLatest.roundId} (answer ${f.aggregatorLatest.answer}) disagrees with the proxy's round ${own} (answer ${f.answer})`,
      );
  }
  if (f.answer <= 0n) problems.push(`latest answer ${f.answer} is not positive`);
  if (f.answer > INT64_MAX) problems.push(`latest answer ${f.answer} does not fit int64`);
  if (f.answer < 20n * tickPrice8 || f.answer > 1_000_000n * tickPrice8)
    problems.push(
      `latest answer ${f.answer} is outside the scale guard [20, 1,000,000] × tick ${tickPrice8}`,
    );
  if (close8 === undefined)
    notMeasured.push("latest answer against the replay dataset's last close (no --closes file)");
  else if (close8 <= 0n || f.answer * 2n < close8 || f.answer > close8 * 2n)
    problems.push(
      `latest answer ${f.answer} is not within a factor of 2 of the dataset close ${close8}`,
    );
  return { ticker, feed, problems, notMeasured, notes };
}

type RoundData = readonly [bigint, bigint, bigint, bigint, bigint];

/**
 * The proxy's facts, its current aggregator's latest round and that aggregator's runtime code, all read at one block so
 * a round written between two reads cannot make them disagree. The aggregator's own revert of the direct read is
 * recorded as null; any other error is thrown (core's isRevert: a node failure such as "header not found", which viem
 * files as a contract revert, is an error of the run, never a finding).
 */
export async function readFacts(
  client: Pick<PublicClient, "readContract" | "getBlockNumber" | "getCode">,
  feed: Address,
): Promise<FeedFacts> {
  const blockNumber = await client.getBlockNumber();
  const read = (
    functionName:
      | "decimals"
      | "description"
      | "accessController"
      | "aggregator"
      | "phaseId"
      | "latestRoundData",
  ) => client.readContract({ address: feed, abi: PROXY_ABI, functionName, blockNumber });
  const [decimals, description, accessController, aggregator, phaseId, round] = (await Promise.all([
    read("decimals"),
    read("description"),
    read("accessController"),
    read("aggregator"),
    read("phaseId"),
    read("latestRoundData"),
  ])) as [number, string, Address, Address, number, RoundData];
  const phaseAggregator = (await client.readContract({
    address: feed,
    abi: PROXY_ABI,
    functionName: "phaseAggregators",
    args: [Number(phaseId)],
    blockNumber,
  })) as Address;
  let aggregatorLatest: FeedFacts["aggregatorLatest"] = null;
  try {
    const a = (await client.readContract({
      address: aggregator,
      abi: PROXY_ABI,
      functionName: "latestRoundData",
      blockNumber,
    })) as RoundData;
    aggregatorLatest = { roundId: a[0], answer: a[1] };
  } catch (e) {
    if (!isRevert(e)) throw e;
  }
  const aggregatorCode = await client.getCode({ address: aggregator, blockNumber });
  return {
    decimals: Number(decimals),
    description,
    accessController,
    aggregator,
    phaseId: Number(phaseId),
    phaseAggregator,
    roundId: round[0],
    answer: round[1],
    updatedAt: Number(round[3]),
    aggregatorLatest,
    aggregatorCode,
  };
}

export type RoundCheck = {
  phase: number;
  problems: string[];
  notMeasured: string[];
  notes: string[];
};

export type RoundsClient = Pick<PublicClient, "readContract" | "getBlock" | "getLogs">;

type Round = readonly [bigint, bigint, bigint, bigint, bigint];

/** A round read through the proxy, or "reverted" when the proxy (or the phase's aggregator behind it) reverts. Any
 *  other error is thrown, a node failure included (isRevert). */
async function roundThroughProxy(
  client: RoundsClient,
  feed: Address,
  id: bigint,
): Promise<Round | "reverted"> {
  try {
    return (await client.readContract({
      address: feed,
      abi: PROXY_ABI,
      functionName: "getRoundData",
      args: [id],
    })) as Round;
  } catch (e) {
    if (!isRevert(e)) throw e;
    return "reverted";
  }
}

const present = (r: Round | "reverted"): r is Round => r !== "reverted" && r[3] !== 0n;

async function blockTime(client: RoundsClient, n: bigint): Promise<bigint> {
  return (await client.getBlock({ blockNumber: n })).timestamp;
}

/** The lowest block number in [lo, hi] whose timestamp is above `ts` (or ≥ when `orEqual`); hi + 1 if none. */
async function lowestBlockAfter(
  client: RoundsClient,
  ts: bigint,
  lo: bigint,
  hi: bigint,
  orEqual: boolean,
): Promise<bigint> {
  let [a, b] = [lo, hi + 1n];
  while (a < b) {
    const mid = (a + b) / 2n;
    const t = await blockTime(client, mid);
    if (orEqual ? t >= ts : t > ts) b = mid;
    else a = mid + 1n;
  }
  return a;
}

/** The last round id of phase `phase` that answers through the proxy, given that its round 1 does. */
async function lastRoundOfPhase(
  client: RoundsClient,
  feed: Address,
  phase: bigint,
): Promise<bigint> {
  const base = phase << 64n;
  let lo = 1n;
  let hi = 2n;
  while (hi <= 0xffffffffn && present(await roundThroughProxy(client, feed, base | hi)))
    [lo, hi] = [hi, hi * 2n];
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (present(await roundThroughProxy(client, feed, base | mid))) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * The round facts of one proxy: the latest round was written at `updatedAt` (its AnswerUpdated event is in a block
 * stamped exactly `updatedAt`, no later than the chain head) and follows the round before it in time; if the proxy is
 * past phase 1, the previous phase's rounds still answer through the proxy.
 */
export async function checkRounds(
  client: RoundsClient,
  feed: Address,
  aggregator: Address,
): Promise<RoundCheck> {
  const problems: string[] = [];
  const notMeasured: string[] = [];
  const notes: string[] = [];
  const [id, , , updatedAt] = (await client.readContract({
    address: feed,
    abi: PROXY_ABI,
    functionName: "latestRoundData",
  })) as Round;
  const phase = id >> 64n;
  const aggRound = id & MASK64;
  const head = await client.getBlock();
  if (updatedAt === 0n || updatedAt > head.timestamp)
    problems.push(
      `latest round ${id} has updatedAt ${updatedAt}, after the head block's ${head.timestamp}`,
    );

  if (aggRound > 1n) {
    const prev = await roundThroughProxy(client, feed, id - 1n);
    if (!present(prev) || prev[3] > updatedAt)
      problems.push(
        `round ${id - 1n} (${present(prev) ? `updatedAt ${prev[3]}` : "absent"}) is not before the latest round (${updatedAt})`,
      );
  }

  // The blocks stamped exactly updatedAt; the round's AnswerUpdated event must be in one of them.
  // Back from the head, doubling, to a block stamped earlier: a public node refuses the oldest blocks.
  let back = 1n;
  while (back < head.number && (await blockTime(client, head.number - back)) >= updatedAt)
    back *= 2n;
  const early = back < head.number ? head.number - back : 0n;
  const from = await lowestBlockAfter(client, updatedAt, early, head.number, true);
  // A few blocks share a second: step forward, doubling, to a block stamped later, then search back.
  let upper = from + 1n;
  while (upper < head.number && (await blockTime(client, upper)) <= updatedAt)
    upper = from + (upper - from) * 2n;
  if (upper > head.number) upper = head.number; // bigint: no Math.min
  const to = (await lowestBlockAfter(client, updatedAt, from, upper, false)) - 1n;
  if (to < from) {
    problems.push(`no block has timestamp ${updatedAt}: updatedAt is not the writing block's time`);
  } else {
    const logs = await client.getLogs({
      address: aggregator,
      event: ANSWER_UPDATED,
      args: { roundId: aggRound },
      fromBlock: from,
      toBlock: to,
    });
    const log = logs[0];
    if (log === undefined)
      problems.push(
        `no AnswerUpdated for aggregator round ${aggRound} in blocks ${from}..${to} (stamped ${updatedAt}): updatedAt is not the writing block's time`,
      );
    else if (log.args.updatedAt !== updatedAt)
      problems.push(
        `AnswerUpdated in block ${log.blockNumber} says updatedAt ${log.args.updatedAt}, the proxy ${updatedAt}`,
      );
    else notes.push(`round ${aggRound} written in block ${log.blockNumber}, stamped updatedAt`);
  }

  if (phase <= 1n) {
    notMeasured.push(`old-phase reads (the proxy is in phase ${phase}; no earlier phase to read)`);
  } else {
    const old = phase - 1n;
    const round1 = await roundThroughProxy(client, feed, (old << 64n) | 1n);
    if (!present(round1)) {
      problems.push(
        `phase ${old} round 1 does not answer through the proxy (${round1 === "reverted" ? "reverts" : "zeros"})`,
      );
    } else {
      const last = await lastRoundOfPhase(client, feed, old);
      const unknown = await roundThroughProxy(client, feed, (old << 64n) | (last + 1n));
      notes.push(
        `phase ${old} answers through the proxy up to round ${last}; its unknown round ${last + 1n} ${unknown === "reverted" ? "reverts" : "answers zeros"}`,
      );
    }
  }
  return { phase: Number(phase), problems, notMeasured, notes };
}

async function main(rpc: string): Promise<number> {
  const at = process.argv.indexOf("--closes");
  const closesPath = at === -1 ? undefined : process.argv[at + 1];
  const cfgPath = join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "contracts",
    "config",
    "assets.8453.json",
  );
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
    tickPrice8: Record<string, number>;
    assets: Record<string, { clFeed?: Address }>;
  };
  const closes = closesPath
    ? (JSON.parse(readFileSync(closesPath, "utf8")) as Record<string, string>)
    : undefined;
  const client = createPublicClient({ transport: http(rpc, { retryCount: 5, retryDelay: 500 }) });
  const id = await client.getChainId();
  if (id !== BASE.id) {
    console.error(`RPC_8453 is a node of chain ${id}, not of Base (${BASE.id})`);
    return 1;
  }
  let failed = 0;
  for (const [t, { clFeed: feed }] of Object.entries(cfg.assets)) {
    const step = cfg.tickPrice8[t];
    if (!feed || !step) {
      console.error(`${t}: no clFeed or no tickPrice8 in contracts/config/assets.8453.json`);
      failed++;
      continue;
    }
    const close = closes?.[t];
    const facts = await readFacts(client, feed);
    const r = checkFeed(
      t,
      feed,
      facts,
      close === undefined ? undefined : BigInt(close),
      BigInt(step),
    );
    const rounds = await checkRounds(client, feed, facts.aggregator);
    const problems = [...r.problems, ...rounds.problems];
    const notMeasured = [...r.notMeasured, ...rounds.notMeasured];
    const note = notMeasured.length ? ` (not measured: ${notMeasured.join("; ")})` : "";
    console.log(
      `${t.padEnd(6)} ${feed} ${problems.length ? `FAIL ${problems.join("; ")}` : "ok"}${note}`,
    );
    for (const n of [...r.notes, ...rounds.notes]) console.log(`       ${n}`);
    if (problems.length) failed++;
  }
  return failed ? 1 : 0;
}

if (import.meta.main) {
  const rpc = process.env.RPC_8453;
  if (!rpc) {
    console.error("RPC_8453 is not set");
    process.exit(1);
  }
  hideUrl(rpc);
  try {
    process.exit(await main(rpc));
  } catch (e) {
    // Never the message or the cause: viem errors carry the RPC URL, which may hold an API key.
    console.error(`feed-check failed: ${safeErrorText(e)}`);
    process.exit(1);
  }
}
