// The TypeScript reference (M8 spec §6.4, layer 1): what the published rule gives for every token-day of a dataset,
// worked out with @closari/core's rule functions only. Times and reads are those of the day's two blocks.
import { type proof, settlement, strikes } from "@closari/core";
import { opens, PROFILES, type Settings, volBpsOf } from "./settings.ts";
import type { Dataset, DayResult, Expected, Outcome, Ticker, TokenDay } from "./types.ts";
import type { DatasetSession } from "./window.ts";

const { CA_AFTER, SETTLE_WINDOW, VoidReason } = settlement;
type Round = settlement.Round;
type Token = proof.TokenState;

/** An earlier session as a listing sees it. `day` is null when the token was not listed for it. */
export type Past = {
  closeTs: number;
  day: { price8: bigint; dayVoid: number; finalFrom: number } | null;
};

/** The rules, from core wherever core has them. A test passes a wrong one to prove that the data would show it. */
export const RULES = {
  /** The listing reference: always the proxy's latest round (settlement spec §8, C15). `visible` is ordered by round id,
   *  so its last round is the latest one of the current phase. */
  listingRound: (visible: Round[], _past: Past[]): Round | undefined => visible.at(-1),
  /** The close that bounds it: that of the trading day directly before, when it was listed and is not void (C15). */
  listingBound: ([before]: Past[]): bigint | null =>
    before?.day && before.day.dayVoid === VoidReason.NONE ? before.day.price8 : null,
  listingGuards: settlement.listingReference,
  closeRound: settlement.closeRule,
  /** §4.4, guard 1: a scheduled change that takes effect from the listing up to an hour after the bell. */
  scheduled: (t: Token, snapshot: bigint, from: number, closeTs: number): boolean =>
    t.newUIMultiplier !== snapshot &&
    t.effectiveAt >= BigInt(from) &&
    t.effectiveAt <= BigInt(closeTs + CA_AFTER),
  closeGuards: settlement.closeGuards,
  outcome: settlement.marketOutcome,
};
export type Rules = typeof RULES;

const ONE = 10n ** 18n;
const QUIET: Token = {
  uiMultiplier: ONE,
  newUIMultiplier: ONE,
  effectiveAt: 0n,
  oraclePaused: false,
};

/** The token at the day's two blocks. When either was not read, both replays go on with a token that does nothing: the
 *  corporate-action and pause guards are then not measured, and the result says so. */
function tokenOf(t: TokenDay): { token: DayResult["token"]; listing: Token; settling: Token } {
  if (t.listing === "unknown" || t.settlement === "unknown")
    return { token: "unknown", listing: QUIET, settling: QUIET };
  return { token: "read", listing: t.listing, settling: t.settlement };
}

type Listed = Exclude<Expected, { refused: string }>;
type DayInput = {
  settings: Settings;
  spec: Ticker;
  session: DatasetSession;
  listedAt: number;
  settledAt: number;
  rounds: Round[];
  listing: Token;
  settling: Token;
  past: Past[];
};

/** Why MarketFactory.listDay would refuse, by its error's name and in its order; null when it lists. verifyDataset makes
 *  sure that every listing lies between the bell before and the last hour before the open, so it is neither too early
 *  nor too late. */
function refusal(i: DayInput, latest: Round | undefined, rules: Rules): string | null {
  const { listing, listedAt, session } = i;
  if (listing.oraclePaused) return "OraclePaused";
  if (
    listing.newUIMultiplier !== listing.uiMultiplier &&
    listing.effectiveAt <= BigInt(session.closeTs + CA_AFTER)
  )
    return "CorporateActionPending";
  const before = i.past[0]?.day;
  if (before && listedAt < before.finalFrom) return "PreviousDayNotFinal";
  if (!latest) return "BadReferencePrice";
  return rules.listingGuards({
    answer: latest.answer,
    updatedAt: latest.updatedAt,
    now: listedAt,
    tickPrice8: BigInt(i.spec.tickPrice8),
    prevClose8: rules.listingBound(i.past),
  });
}

function replayDay(i: DayInput, rules: Rules): { expected: Expected; day: Past["day"] } {
  const { settings, spec, session, listing, settling } = i;
  const visible = (ts: number) => i.rounds.filter((r) => r.updatedAt <= ts);
  const latest = rules.listingRound(visible(i.listedAt), i.past);
  const refused = refusal(i, latest, rules);
  if (refused !== null || !latest)
    return { expected: { refused: refused ?? "BadReferencePrice" }, day: null };

  const tick = BigInt(spec.tickPrice8);
  const above = strikes.positional(latest.answer, settings.strikeBps, tick);
  const edges = strikes.compact(strikes.positional(latest.answer, settings.edgeBps, tick));

  // The close, as the settling block sees it.
  const seen = visible(i.settledAt);
  const phase = settlement.phaseOf((seen.at(-1) as Round).roundId);
  const round = rules.closeRound(seen, session.closeTs, phase);
  const dayVoid = !round
    ? VoidReason.NO_PRICE
    : rules.closeGuards({
        corpAction:
          settling.uiMultiplier !== listing.uiMultiplier ||
          rules.scheduled(settling, listing.uiMultiplier, i.listedAt, session.closeTs),
        oraclePaused: settling.oraclePaused,
        answer: round.answer,
        updatedAt: round.updatedAt,
        closeTs: session.closeTs,
        refPrice8: latest.answer,
      });
  const price8 = round ? settlement.storedPrice8(round.answer) : 0n;
  const outcome = (kind: settlement.KindName, es: bigint[]): Outcome => {
    const o = rules.outcome(kind, es, { price8, dayVoid }, spec.tieBandBps);
    return (o.winner ?? o.voidReason) as Outcome;
  };
  // The factory's skip reasons: 1 a collapsed strike, 4 no edge left, 6 an inner bucket too narrow for the tie band, and
  // 2 a budget that gives the market too little liquidity.
  const poor = (es: bigint[]) =>
    opens(latest.answer, es, volBpsOf(spec.ticker), settings.budget) ? null : 2;
  const skips = above.map((e) => (e === 0n ? 1 : poor([e])));
  const hasRange = settings.edgeBps.length > 0;
  const narrow = settlement.rangeBucketNarrow(edges, spec.tieBandBps);
  const skippedRange = edges.length === 0 ? 4 : narrow ? 6 : poor(edges);
  if (skippedRange !== null && !skips.includes(null))
    return { expected: { refused: "NoMarketsOpened" }, day: null };
  return {
    expected: {
      reference: { price8: String(latest.answer), roundId: String(latest.roundId) },
      close: {
        roundId: String(round?.roundId ?? 0),
        price8: String(price8),
        dayVoid: settlement.voidReasonName(dayVoid),
      },
      above: above.map((e, k): Listed["above"][number] => {
        const skip = skips[k] ?? null;
        return skip === null
          ? { strike8: String(e), outcome: outcome("ABOVE", [e]) }
          : { strike8: "0", outcome: `SKIP_${skip}` };
      }),
      range: !hasRange
        ? null
        : skippedRange === null
          ? { edges8: edges.map(String), outcome: outcome("RANGE", edges) }
          : { edges8: [], outcome: `SKIP_${skippedRange}` },
    },
    // Without a close round nobody can settle, and the day is final only once voidExpired works.
    day: {
      price8,
      dayVoid,
      finalFrom: round ? i.settledAt : session.closeTs + SETTLE_WINDOW + 1,
    },
  };
}

/** Every token-day of the dataset, by ticker and then by day. The token-days in `missed` are never listed. */
export function replay(
  d: Dataset,
  rules: Rules = RULES,
  settings: Settings = PROFILES.production,
): DayResult[] {
  const out: DayResult[] = [];
  for (const spec of d.manifest.tickers) {
    const { ticker } = spec;
    const past: Past[] = []; // the newest session at the front
    for (const session of d.sessions) {
      const { iso, closeTs } = session;
      const tokens = d.tokens[ticker]?.find((t) => t.iso === iso);
      const blocks = d.blocks.find((b) => b.iso === iso);
      let day: Past["day"] = null;
      if (tokens && blocks) {
        const { token, listing, settling } = tokenOf(tokens);
        const [listedAt, settledAt] = [blocks.listing.ts, blocks.settlement.ts];
        const rounds = d.rounds[ticker] ?? [];
        const r = replayDay(
          { settings, spec, session, listedAt, settledAt, rounds, listing, settling, past },
          rules,
        );
        out.push({ ticker, iso, token, ...r.expected });
        day = r.day;
      }
      past.unshift({ closeTs, day });
    }
  }
  return out;
}
