// The replay dataset (M8 spec §6.3): replay/datasets/<window end>/ holds manifest.json, sessions.json, blocks.json,
// chainlink/<ticker>.jsonl and tokens/<ticker>.jsonl. On disk every bigint is a decimal string.
import type { proof, settlement } from "@closari/core";
import type { DatasetSession } from "./window.ts";

export const FORMAT = 1;

/** SettlementOracle.SETTLE_DELAY (settlement spec C31): settleClose needs block.timestamp > closeTs + 300.
 *  @closari/core exports the same constant once the settlement fixes are merged; use that one then. */
export const SETTLE_DELAY = 300;

/** A block and its own timestamp. */
export type BlockRef = { ts: number; block: number };
/** `listing`: the block that lists the day. `settlement`: the settling block, the earliest one with a timestamp above
 *  closeTs + SETTLE_DELAY. A round is visible in a block when its updatedAt is at or before the block's timestamp. */
export type DayBlocks = { iso: string; listing: BlockRef; settlement: BlockRef };

/** The token as it stood at the end of a block, or "unknown" when no archive node could be asked. */
export type TokenRead = proof.TokenState | "unknown";
/** The state at the day's two blocks. The settlement guards read the token in the settling call, not at the bell. */
export type TokenDay = { iso: string; listing: TokenRead; settlement: TokenRead };

export type Ticker = { ticker: string; tickPrice8: string; tieBandBps: number };

/** The winning outcome's index, or why the market voided. */
export type Outcome = number | settlement.VoidReasonName;
/** What one token-day must give, in the contracts' own terms. */
export type Expected = {
  /** DayInfo.refPrice8 and refRoundId ("0" for a stored close, whose day is `closeOf`). */
  reference: { price8: string; roundId: string; closeOf: string | null };
  /** CloseResult: roundId "0" and price8 "0" when nobody could settle the day. */
  close: { roundId: string; price8: string; dayVoid: settlement.VoidReasonName };
  above: { strike8: string; outcome: Outcome }[];
  range: { edges8: string[]; outcome: Outcome };
};
/** One token-day of a synthetic dataset: the situations planted in it and its expected result. */
export type Case = { ticker: string; iso: string; plants: string[]; expected: Expected };

export type Manifest = {
  format: number;
  /** `end` is the newest listed day, `days` the number of listed days, `roundsFrom` the time from which every round is
   *  included. A phase that opened before it keeps its opening round, so its round ids may jump once, right after it. */
  window: { end: string; days: number; roundsFrom: number };
  tickers: Ticker[];
  sources: { sessions: string; chainlink: string; tokens: string; blocks: string };
  collectorVersion: string;
  rpcKind: "none" | "current" | "archive";
  /** Listed days on which one ticker got no markets: a replay must not list these token-days, and they have no token
   *  line. For synthetic data only: with an `rpcKind` other than "none", verifyDataset refuses any. */
  missed?: { ticker: string; iso: string }[];
  cases?: Case[];
  /** sha256 of every other file, by its path in the dataset. */
  files: Record<string, string>;
};

export type Dataset = {
  manifest: Omit<Manifest, "files">;
  sessions: DatasetSession[];
  blocks: DayBlocks[];
  /** By ticker, ordered by round id. */
  rounds: Record<string, settlement.Round[]>;
  tokens: Record<string, TokenDay[]>;
};
