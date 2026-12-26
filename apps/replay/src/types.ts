// The replay dataset (M8 spec §6.3): replay/datasets/<window end>/ holds manifest.json, sessions.json, blocks.json,
// chainlink/<ticker>.jsonl and tokens/<ticker>.jsonl. On disk every bigint is a decimal string.
import type { proof, settlement } from "@closari/core";
import type { DatasetSession } from "./window.ts";

export const FORMAT = 1;

/** A block and its own timestamp. */
export type BlockRef = { ts: number; block: number };
/** `listing`: the block that lists the day. `settlement`: the settling block, the earliest one with a timestamp above
 *  closeTs + settlement.SETTLE_DELAY. A round is visible in a block when its updatedAt is at or before the block's timestamp. */
export type DayBlocks = { iso: string; listing: BlockRef; settlement: BlockRef };

/** The token as it stood at the end of a block, or "unknown" when no archive node could be asked. */
export type TokenRead = proof.TokenState | "unknown";
/** The state at the day's two blocks. The settlement guards read the token in the settling call, not at the bell. */
export type TokenDay = {
  iso: string;
  listing: TokenRead;
  settlement: TokenRead;
  /** Collected with an archive RPC only: the latest round id that the feed's proxy gave in these two blocks. */
  latestRounds?: { listing: string; settlement: string };
};

/** `token` and `feed` are the addresses on the dataset's chain; synthetic data has none. */
export type Ticker = {
  ticker: string;
  tickPrice8: string;
  tieBandBps: number;
  token?: string;
  feed?: string;
};

/** What the collector read of one phase, in the aggregator's own round numbers. Round times are `updatedAt`. */
export type WalkedPhase = {
  phase: number;
  /** The earliest and the last round from `window.roundsFrom` to the last settling block; null when there is none. */
  rounds: [number, number] | null;
  /** The time of the round before them, null when they start with the phase's opening round. */
  before: number | null;
  /** The time of the round after them, null when none was written yet. */
  after: number | null;
};

/** The winning outcome's index, why the market voided, or the factory's reason for not opening it. */
export type Outcome = number | settlement.VoidReasonName | `SKIP_${number}`;
/** What one token-day gives, in the contracts' own terms. `refused` is the name of the error listDay reverts with: there
 *  are no markets then, and nothing to settle. */
export type Expected =
  | { refused: string }
  | {
      /** DayInfo.refPrice8 and refRoundId. */
      reference: { price8: string; roundId: string };
      /** CloseResult: roundId "0" and price8 "0" when nobody could settle the day. */
      close: { roundId: string; price8: string; dayVoid: settlement.VoidReasonName };
      /** In template order. A market that was not opened has strike "0", or no edges. */
      above: { strike8: string; outcome: Outcome }[];
      /** null: the template has no range edges, so the listing has no place for a RANGE market. */
      range: { edges8: string[]; outcome: Outcome } | null;
    };
/** One line of a replay's output. With `token` "unknown", the corporate-action and pause guards were not measured. */
export type DayResult = { ticker: string; iso: string; token: "read" | "unknown" } & Expected;
/** One token-day of a synthetic dataset: the situations planted in it and its expected result. */
export type Case = { ticker: string; iso: string; plants: string[]; expected: Expected };

export type Manifest = {
  format: number;
  /** The chain that it was read from; a dataset without it is of Robinhood Chain, 4663, or synthetic. */
  chain?: number;
  /** `end` is the newest listed day, `days` the number of listed days, `roundsFrom` the time from which every round is
   *  included. A phase that opened before it keeps its opening round, so its round ids may jump once, right after it. */
  window: { end: string; days: number; roundsFrom: number };
  tickers: Ticker[];
  sources: { sessions: string; chainlink: string; tokens: string; blocks: string };
  collectorVersion: string;
  /** "none": synthetic data. "current": collected without an archive RPC, so no token state is known. */
  rpcKind: "none" | "current" | "archive";
  /** Collected data only, by ticker: every phase of the feed up to the window's end. */
  walked?: Record<string, WalkedPhase[]>;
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
