// Reads, writes and verifies a replay dataset (M8 spec §6.3). The format is in types.ts.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { settlement } from "@closari/core";
import {
  type BlockRef,
  type Dataset,
  type DayBlocks,
  FORMAT,
  type Manifest,
  type TokenDay,
  type TokenRead,
} from "./types.ts";
import { type DatasetSession, sessionsForWindow, windowEnding } from "./window.ts";

const { MIN_TIE_BAND_BPS: MIN_BAND, MAX_TIE_BAND_BPS: MAX_BAND } = settlement;
/** MarketFactory.NO_LISTING_BEFORE_HALT: listDay refuses the last hour before trading ends, at the open (M9 H1, H2). */
const LISTING_ENDS = 3_600;
const MANIFEST = "manifest.json";
const roundsFile = (ticker: string) => `chainlink/${ticker}.jsonl`;
const tokensFile = (ticker: string) => `tokens/${ticker}.jsonl`;

const sha256 = (data: string | Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(data).digest("hex");

// ------------------------------------------------------------------ write

const json = (v: unknown): string =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));

/** JSON with one line per entry down to `depth` levels, and each deeper value on one line. */
function pretty(v: unknown, depth: number, pad = ""): string {
  if (depth === 0 || typeof v !== "object" || v === null) return json(v);
  const inner = `${pad}  `;
  const [open, close] = Array.isArray(v) ? "[]" : "{}";
  const rows = Object.entries(v)
    .filter(([, x]) => x !== undefined)
    .map(([k, x]) => {
      const text = pretty(x, depth - 1, inner);
      return Array.isArray(v) ? inner + text : `${inner}${json(k)}: ${text}`;
    });
  return rows.length === 0 ? `${open}${close}` : `${open}\n${rows.join(",\n")}\n${pad}${close}`;
}
const lines = (rows: readonly unknown[]): string => rows.map((r) => `${json(r)}\n`).join("");

/** Every file of the dataset by path, the manifest last. The same dataset always gives the same bytes. */
export function renderDataset(d: Dataset): Map<string, string> {
  const files = new Map<string, string>([
    ["blocks.json", `${pretty(d.blocks, 1)}\n`],
    ["sessions.json", `${pretty(d.sessions, 1)}\n`],
  ]);
  for (const { ticker } of d.manifest.tickers) {
    files.set(roundsFile(ticker), lines(d.rounds[ticker] ?? []));
    files.set(tokensFile(ticker), lines(d.tokens[ticker] ?? []));
  }
  const hashes = Object.fromEntries(
    [...files.keys()].sort().map((f) => [f, sha256(files.get(f) as string)]),
  );
  return files.set(MANIFEST, `${pretty({ ...d.manifest, files: hashes }, 2)}\n`);
}

/** Writes the manifest last, so a run that stops half way leaves no dataset that verifies. */
export function writeDataset(dir: string, d: Dataset): void {
  for (const [file, text] of renderDataset(d)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
}

// ------------------------------------------------------------------ read

type Row = Record<string, unknown>;

function big(row: Row, key: string, where: string): bigint {
  const v = row[key];
  if (typeof v !== "string" || !/^-?\d+$/.test(v))
    throw new Error(`${where}: ${key} is not a decimal string`);
  return BigInt(v);
}
function int(row: Row, key: string, where: string): number {
  const v = row[key];
  if (!Number.isSafeInteger(v)) throw new Error(`${where}: ${key} is not a whole number`);
  return v as number;
}

function readLines<T>(dir: string, file: string, parse: (row: Row, where: string) => T): T[] {
  const text = readFileSync(join(dir, file), "utf8");
  if (text !== "" && !text.endsWith("\n")) throw new Error(`${file}: the last line is cut off`);
  return text
    .split("\n")
    .slice(0, -1)
    .map((line, i) => parse(JSON.parse(line) as Row, `${file}:${i + 1}`));
}

const parseRound = (r: Row, where: string): settlement.Round => ({
  roundId: big(r, "roundId", where),
  answer: big(r, "answer", where),
  startedAt: int(r, "startedAt", where),
  updatedAt: int(r, "updatedAt", where),
});

function parseToken(v: unknown, where: string): TokenRead {
  if (v === "unknown") return v;
  const r = (v ?? {}) as Row;
  if (typeof r.oraclePaused !== "boolean")
    throw new Error(`${where}: oraclePaused is not true or false`);
  return {
    uiMultiplier: big(r, "uiMultiplier", where),
    newUIMultiplier: big(r, "newUIMultiplier", where),
    effectiveAt: big(r, "effectiveAt", where),
    oraclePaused: r.oraclePaused,
  };
}
function parseTokenDay(r: Row, where: string): TokenDay {
  const day = {
    iso: String(r.iso),
    listing: parseToken(r.listing, `${where} listing`),
    settlement: parseToken(r.settlement, `${where} settlement`),
  };
  if (r.latestRounds === undefined) return day;
  const { listing, settlement: settle } = {
    listing: big(r.latestRounds as Row, "listing", `${where} latestRounds`),
    settlement: big(r.latestRounds as Row, "settlement", `${where} latestRounds`),
  };
  return { ...day, latestRounds: { listing: String(listing), settlement: String(settle) } };
}

const readJson = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));

/** Reads a dataset without checking its hashes: call verifyDataset before trusting one. */
export function readDataset(dir: string): Dataset {
  const { files: _, ...manifest } = readJson(dir, MANIFEST) as Manifest;
  const perTicker = <T>(read: (ticker: string) => T): Record<string, T> =>
    Object.fromEntries(manifest.tickers.map(({ ticker }) => [ticker, read(ticker)]));
  return {
    manifest,
    sessions: readJson(dir, "sessions.json") as DatasetSession[],
    blocks: readJson(dir, "blocks.json") as DayBlocks[],
    rounds: perTicker((t) => readLines(dir, roundsFile(t), parseRound)),
    tokens: perTicker((t) => readLines(dir, tokensFile(t), parseTokenDay)),
  };
}

// ------------------------------------------------------------------ verify

/** `errors`: everything wrong with the dataset, empty when it can be used. `tokenDays`: how many token-days a replay of
 *  it must give, 0 when there is an error. A later step that got fewer results has to fail. */
export type Verdict = { errors: string[]; tokenDays: number };

/** Checks the manifest, which has no hash of its own, and recomputes every hash. Then checks what a hash cannot show:
 *  gaps in the round ids, days or blocks that are missing or out of place, and a ticker without a single token-day.
 *  For collected data also that each file ends where the feed did, and that the last round a block could see is the one
 *  the proxy gave in that block. */
export function verifyDataset(dir: string): Verdict {
  const refused = (...errors: string[]): Verdict => ({ errors, tokenDays: 0 });
  if (!existsSync(join(dir, MANIFEST))) return refused(`${MANIFEST}: missing`);
  try {
    const m = readJson(dir, MANIFEST) as Manifest;
    if (m.format !== FORMAT)
      return refused(`${MANIFEST}: format ${m.format}, this code reads ${FORMAT}`);
    const manifest = manifestErrors(m);
    if (manifest.length > 0) return refused(...manifest);
    const files = fileErrors(dir, m);
    if (files.length > 0) return refused(...files);
    const d = readDataset(dir);
    const errors = contentErrors(d);
    if (errors.length > 0) return refused(...errors);
    // Each ticker has exactly one token line for each of its token-days: contentErrors made sure of it.
    return { errors, tokenDays: Object.values(d.tokens).flat().length };
  } catch (e) {
    return refused(e instanceof Error ? e.message : String(e));
  }
}

const RPC_KINDS: readonly string[] = ["none", "current", "archive"] satisfies Manifest["rpcKind"][];
const SOURCES = ["sessions", "chainlink", "tokens", "blocks"] as const;

const isText = (v: unknown) => typeof v === "string" && v.trim() !== "";
const isCount = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
/** Names joined by "/": no "..", no leading "/", no drive letter, no backslash. */
const isPlainPath = (file: string) => file.split("/").every((p) => /^\w[\w.-]*$/.test(p));

/** `m` is whatever the file held: its type is what these checks establish. */
function manifestErrors(m: Manifest): string[] {
  const errors: string[] = [];
  const need = (ok: boolean, what: string) => {
    if (!ok) errors.push(`${MANIFEST}: ${what}`);
  };
  const w = m.window;
  need(
    /^\d{4}-\d\d-\d\d$/.test(w?.end) && isCount(w.days) && isCount(w.roundsFrom),
    "window needs an end date, a number of days and roundsFrom",
  );
  for (const name of SOURCES)
    need(isText(m.sources?.[name]), `sources does not say where ${name} came from`);
  need(isText(m.collectorVersion), "collectorVersion is missing");
  need(RPC_KINDS.includes(m.rpcKind), "rpcKind must be none, current or archive");
  const tickers = Array.isArray(m.tickers) ? m.tickers : [];
  need(tickers.length > 0, "tickers must be a list with at least one ticker");
  const collected = m.rpcKind === "current" || m.rpcKind === "archive";
  const seen = new Set<string>();
  for (const { ticker, tickPrice8, tieBandBps, token, feed } of tickers) {
    need(
      typeof ticker === "string" && /^[A-Z]{1,6}$/.test(ticker),
      `${ticker} is not a ticker of one to six capital letters`,
    );
    need(!seen.has(ticker), `${ticker} is listed twice`);
    seen.add(ticker);
    need(
      typeof tickPrice8 === "string" && /^[1-9]\d*$/.test(tickPrice8),
      `${ticker} needs a positive tickPrice8`,
    );
    need(
      Number.isInteger(tieBandBps) && tieBandBps >= MIN_BAND && tieBandBps <= MAX_BAND,
      `${ticker} needs a tieBandBps from ${MIN_BAND} to ${MAX_BAND}`,
    );
    for (const [name, address] of collected ? Object.entries({ token, feed }) : [])
      need(
        typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address),
        `${ticker} needs the address of its ${name}`,
      );
  }
  need(m.files !== undefined && m.files !== null, "files is missing");
  for (const file of Object.keys(m.files ?? {}))
    need(isPlainPath(file), `${file} is not a path inside the dataset`);
  return errors;
}

function fileErrors(dir: string, m: Manifest): string[] {
  const needed = m.tickers.flatMap(({ ticker }) => [roundsFile(ticker), tokensFile(ticker)]);
  const present = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => !f.isDirectory())
    .map((f) => relative(dir, join(f.parentPath, f.name)).replaceAll("\\", "/"))
    .filter((f) => f !== MANIFEST);
  const unlisted = new Set(["blocks.json", "sessions.json", ...needed, ...present]);
  const errors: string[] = [];
  for (const [file, hash] of Object.entries(m.files)) {
    unlisted.delete(file);
    if (!existsSync(join(dir, file))) errors.push(`${file}: missing`);
    else if (sha256(readFileSync(join(dir, file))) !== hash)
      errors.push(`${file}: sha256 differs from the manifest`);
  }
  return [...errors, ...[...unlisted].map((f) => `${f}: not in the manifest`)];
}

function contentErrors(d: Dataset): string[] {
  const { end, days, roundsFrom } = d.manifest.window;
  const w = windowEnding(end, days);
  const sessions = sessionsForWindow(w);
  if (w.end !== end) return [`${MANIFEST}: a window cannot end on ${end}`];
  if (!Bun.deepEquals(d.sessions, sessions))
    return ["sessions.json: differs from the calendar for this window"];
  const errors: string[] = [];
  if (roundsFrom > (sessions[0] as DatasetSession).openTs)
    errors.push(`${MANIFEST}: roundsFrom is later than the earliest session`);
  const listed = w.days.map((s) => s.iso);
  const missed = d.manifest.missed ?? [];
  if (missed.length > 0 && d.manifest.rpcKind !== "none")
    errors.push(`${MANIFEST}: only synthetic data can have missed token-days`);
  for (const { ticker, iso } of missed)
    if (!listed.includes(iso) || !d.manifest.tickers.some((t) => t.ticker === ticker))
      errors.push(
        `${MANIFEST}: missed names ${ticker} ${iso}, which is not a token-day of this dataset`,
      );
  const isos = (rows: readonly { iso: string }[] = []) => rows.map((r) => r.iso);
  if (Bun.deepEquals(isos(d.blocks), listed)) errors.push(...blockErrors(d.blocks, sessions));
  else errors.push("blocks.json: needs one entry for each listed day, in order");
  for (const { ticker } of d.manifest.tickers) {
    errors.push(...roundErrors(roundsFile(ticker), d.rounds[ticker] ?? [], roundsFrom));
    const days = listed.filter((iso) => !missed.some((x) => x.ticker === ticker && x.iso === iso));
    if (days.length === 0) errors.push(`${MANIFEST}: ${ticker} has no token-day to replay`);
    if (!Bun.deepEquals(isos(d.tokens[ticker]), days))
      errors.push(`${tokensFile(ticker)}: needs one line for each listed day, in order`);
  }
  if (errors.length === 0 && d.manifest.rpcKind !== "none")
    for (const { ticker } of d.manifest.tickers) errors.push(...collectedErrors(d, ticker));
  return errors;
}

/** What only collected data can prove: the edges of the walk, and the proxy's own answers in the days' blocks. */
function collectedErrors(d: Dataset, ticker: string): string[] {
  const errors: string[] = [];
  const rounds = d.rounds[ticker] ?? [];
  const walked = d.manifest.walked?.[ticker] ?? [];
  const [from, to] = [d.manifest.window.roundsFrom, d.blocks.at(-1)?.settlement.ts ?? 0];
  const wanted = walked.flatMap(({ phase, rounds: ends, before, after }, i) => {
    const [first, last] = ends ?? [2, 1];
    if (phase !== i + 1 || (first === 1) !== (before === null))
      errors.push(`${MANIFEST}: ${ticker} phase ${phase} was not walked from its opening round`);
    if (before !== null && before >= from)
      errors.push(`${roundsFile(ticker)}: phase ${phase} starts too late, a round is missing`);
    if (after !== null && after <= to)
      errors.push(`${roundsFile(ticker)}: phase ${phase} ends too early, a round is missing`);
    const numbers = Array.from({ length: last - first + 1 }, (_, k) => first + k);
    return (first > 1 ? [1, ...numbers] : numbers).map((n) =>
      settlement.roundIdOf(BigInt(phase), BigInt(n)),
    );
  });
  if (
    !Bun.deepEquals(
      wanted,
      rounds.map((r) => r.roundId),
    )
  )
    errors.push(`${roundsFile(ticker)}: not the rounds that the manifest says were walked`);

  const known = d.manifest.rpcKind === "archive";
  for (const { iso, listing, settlement: settle, latestRounds } of d.tokens[ticker] ?? []) {
    if (known !== (listing !== "unknown" && settle !== "unknown" && latestRounds !== undefined)) {
      errors.push(`${tokensFile(ticker)}: ${iso} does not fit rpcKind ${d.manifest.rpcKind}`);
      continue;
    }
    const blocks = d.blocks.find((b) => b.iso === iso);
    if (!latestRounds || !blocks) continue;
    for (const when of ["listing", "settlement"] as const) {
      const mine = rounds.filter((r) => r.updatedAt <= blocks[when].ts).at(-1)?.roundId;
      if (String(mine) !== latestRounds[when])
        errors.push(
          `${roundsFile(ticker)}: in the ${when} block of ${iso} the proxy's latest round is ${latestRounds[when]}, here it is ${mine}`,
        );
    }
  }
  return errors;
}

function blockErrors(blocks: readonly DayBlocks[], sessions: readonly DatasetSession[]): string[] {
  const errors: string[] = [];
  const rises = (a: BlockRef, b: BlockRef) => b.ts > a.ts && b.block > a.block;
  let last: BlockRef = { ts: 0, block: 0 };
  for (const { iso, listing, settlement: settle } of blocks) {
    const i = sessions.findIndex((s) => s.iso === iso);
    const { openTs, closeTs } = sessions[i] as DatasetSession;
    const before = sessions[i - 1] as DatasetSession;
    if (listing.ts < before.closeTs || listing.ts + LISTING_ENDS >= openTs)
      errors.push(`blocks.json: ${iso} is listed outside its listing time`);
    if (
      settle.ts <= closeTs + settlement.SETTLE_DELAY ||
      settle.ts > closeTs + settlement.SETTLE_WINDOW
    )
      errors.push(`blocks.json: ${iso} settles outside its settle window`);
    if (!rises(last, listing) || !rises(listing, settle))
      errors.push(`blocks.json: ${iso} has block numbers that do not rise with time`);
    last = settle;
  }
  return errors;
}

/** Round ids are contiguous from 1 inside a phase, so a round that was not collected shows as a jump. One jump is
 *  allowed: from an opening round written before `roundsFrom` to the earliest round after it. */
function roundErrors(
  file: string,
  rounds: readonly settlement.Round[],
  roundsFrom: number,
): string[] {
  if (rounds.length === 0) return [`${file}: no rounds`];
  let phase = 0n;
  let last = { n: 0n, updatedAt: 0 };
  for (const r of rounds) {
    const p = settlement.phaseOf(r.roundId);
    const n = settlement.aggRoundOf(r.roundId);
    if (p !== phase) {
      if (p !== phase + 1n) return [`${file}: phase ${p} follows phase ${phase}`];
      if (n !== 1n) return [`${file}: phase ${p} starts at round ${n}, not at its opening round`];
    } else {
      const jumpAllowed = last.n === 1n && last.updatedAt < roundsFrom && n > 1n;
      if (n !== last.n + 1n && !jumpAllowed)
        return [`${file}: phase ${p} jumps from round ${last.n} to ${n}`];
      if (r.updatedAt < last.updatedAt)
        return [`${file}: phase ${p} round ${n} is older than round ${last.n}`];
    }
    phase = p;
    last = { n, updatedAt: r.updatedAt };
  }
  return [];
}
