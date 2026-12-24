// The trading simulation (M8 spec §6.5): what the pool gains or loses when somebody trades the replayed days. One skilled
// trader sees every feed round and trades each market to its fair price whenever that pays after fees and gas, from the
// listing until the session opens, when trading ends (M9 H1). Beside it,
// if asked for, uninformed trades with a random side and size. The rules are LMSRMarket's: the prior, the liquidity, the
// fee with its ramp, the price limits, the halt, the refund of a void market. Everything here is a simulation on days that
// are over. It says nothing about other days.
import { calendar, lmsr, type settlement } from "@closari/core";
import { RULES, replay } from "./reference.ts";
import { type Settings, volBpsOf } from "./settings.ts";
import type { Dataset, Outcome } from "./types.ts";
import type { DatasetSession } from "./window.ts";

/** LMSRMarket and Constants: the seconds of the fee ramp before the halt, the time before the halt that a void market's
 *  prices are averaged over, and the lowest price of an outcome. */
const RAMP = 1_800;
const VOID_WINDOW = 3_600;
const P_MIN = 0.001;
const PRIOR_MIN = 0.02;
/** FeeRouter: the pool's part of the fees of a market that has a winner. A void market refunds all of them. */
export const POOL_FEE_SHARE = 0.8;

export type Trading = {
  baseFeeBps: number;
  rampMaxBps: number;
  /** Seconds from a round, or from another trade, to the skilled trader's answer. */
  lag: number;
  /** The skilled trader's volatility against the one that the opening prices are set with. */
  volFactor: number;
  /** The part of a day's price variance that falls between the bell before and the open. */
  nightShare: number;
  /** USDG for one transaction of the skilled trader. */
  gas: number;
  /** Trades once only, when the fee ramp is about to start. */
  patient: boolean;
  /** Uninformed volume for each market, as a multiple of its budget, in trades of `size` USDG on average. */
  noise: { multiple: number; size: number; seed: number } | null;
};
export const TRADING: Trading = {
  baseFeeBps: 50,
  rampMaxBps: 250,
  lag: 0,
  volFactor: 1,
  nightShare: 0.5,
  gas: 0.5,
  patient: false,
  noise: null,
};

/** One skilled trader at the profile's fee and gas. */
export const tradingOf = ({ baseFeeBps, gas }: Settings): Trading => ({
  ...TRADING,
  baseFeeBps,
  gas,
});

export type MarketResult = {
  ticker: string;
  iso: string;
  kind: settlement.KindName;
  budget: number;
  outcome: Outcome;
  voided: boolean;
  /** USDG. The pool's result before fees is also the traders' loss before fees. */
  poolBeforeFees: number;
  poolFees: number;
  /** After its fees and gas. */
  skilled: number;
  uninformed: number;
  volume: { skilled: number; uninformed: number };
  trades: { skilled: number; uninformed: number };
  /** The least that the pool could have been left with at any moment, whatever the result: never under minus the budget. */
  worstCase: number;
};

// ------------------------------------------------------------------ one market

type Holder = "skilled" | "uninformed";
const UNIT = 1e6;
const WAD_PER_UNIT = 10n ** 12n;

class Market {
  readonly b: number;
  readonly bWad: bigint;
  /** Shares sold, without the virtual ones the market opens with, in base units: exact, for the booking at the end. */
  readonly sold: bigint[];
  private readonly x0: number[];
  private readonly x0Wad: bigint[];
  readonly held: Record<Holder, number[]>;
  readonly spent: Record<Holder, number> = { skilled: 0, uninformed: 0 };
  readonly fees: Record<Holder, number> = { skilled: 0, uninformed: 0 };
  readonly volume: Record<Holder, number> = { skilled: 0, uninformed: 0 };
  readonly trades: Record<Holder, number> = { skilled: 0, uninformed: 0 };
  readonly path: { ts: number; p: number[] }[] = [];
  worstCase: number;
  private cost: number;

  constructor(
    prior: readonly number[],
    readonly budget: number,
    createdTs: number,
  ) {
    const least = Math.min(...prior);
    this.b = budget / Math.log(1 / least);
    this.bWad = BigInt(Math.floor(this.b * UNIT)) * WAD_PER_UNIT;
    this.x0 = prior.map((p) => this.b * Math.log(p / least));
    this.x0Wad = this.x0.map((v) => BigInt(Math.round(v * UNIT)) * WAD_PER_UNIT);
    this.sold = prior.map(() => 0n);
    this.held = { skilled: prior.map(() => 0), uninformed: prior.map(() => 0) };
    this.cost = lmsr.costFast(this.x0, this.b);
    this.worstCase = 0;
    this.path.push({ ts: createdTs, p: this.prices() });
  }

  private x(): number[] {
    return this.x0.map((v, i) => v + Number(this.sold[i]) / UNIT);
  }
  prices(): number[] {
    return lmsr.pricesFast(this.x(), this.b);
  }

  /** Buys (or sells, when negative) `shares` of outcome k at a fee rate. */
  trade(who: Holder, k: number, shares: number, rate: number, ts: number): void {
    const units = BigInt(Math.trunc(shares * UNIT));
    if (units === 0n) return;
    this.sold[k] = (this.sold[k] as bigint) + units;
    const after = lmsr.costFast(this.x(), this.b);
    const paid = after - this.cost;
    this.cost = after;
    const mine = this.held[who];
    mine[k] = (mine[k] as number) + Number(units) / UNIT;
    this.spent[who] += paid;
    this.fees[who] += Math.abs(paid) * rate;
    this.volume[who] += Math.abs(paid);
    this.trades[who] += 1;
    const received = this.spent.skilled + this.spent.uninformed;
    this.worstCase = Math.min(this.worstCase, received - Number(this.most()) / UNIT);
    this.path.push({ ts, p: this.prices() });
  }
  private most(): bigint {
    let most = 0n;
    for (const v of this.sold) if (v > most) most = v; // bigint: no Math.max
    return most;
  }

  /** What all traders together paid for their shares, from core's 60-digit cost function. */
  received(): number {
    const end = this.x0Wad.map((v, i) => v + (this.sold[i] as bigint) * WAD_PER_UNIT);
    const { costWad } = lmsr;
    return Number(costWad(end, this.bWad).sub(costWad(this.x0Wad, this.bWad)).div("1e18"));
  }

  /** The average price of each outcome from `from` to `to`: what a share of a void market pays, except after a corporate
   *  action or a tie. */
  average(from: number, to: number): number[] {
    const sum = this.sold.map(() => 0);
    this.path.forEach(({ ts, p }, i) => {
      const until = Math.min(this.path[i + 1]?.ts ?? to, to);
      const held = until - Math.max(ts, from);
      if (held > 0) for (const [k, v] of p.entries()) sum[k] = (sum[k] as number) + v * held;
    });
    return sum.map((v) => v / (to - from));
  }
}

// ------------------------------------------------------------------ the traders

/** The shares that move outcome k from price p to `target`, positive when it rises. */
const sharesTo = (b: number, p: number, target: number): number =>
  b * Math.log((target * (1 - p)) / (p * (1 - target)));

/** The skilled trader's best next trade at these fair prices, or null when none pays for its fee and gas. */
function bestTrade(
  m: Market,
  fair: readonly number[],
  rate: number,
  gas: number,
): { k: number; shares: number } | null {
  const p = m.prices();
  let best: { k: number; shares: number; gain: number } | null = null;
  p.forEach((pk, k) => {
    const value = fair[k] as number;
    // Every price stays between P_MIN and 1 − P_MIN: a rise of one lowers the others in proportion.
    const others = Math.min(...p.filter((_, j) => j !== k));
    const highest = Math.min(1 - P_MIN, 1 - (P_MIN * (1 - pk)) / others);
    const up = Math.min(value / (1 + rate), highest);
    if (up > pk) {
      const shares = sharesTo(m.b, pk, up);
      const cost = m.b * Math.log(1 - pk + pk * Math.exp(shares / m.b));
      const gain = value * shares - cost * (1 + rate) - gas;
      if (gain > (best?.gain ?? 0)) best = { k, shares, gain };
    }
    const down = Math.max(value / (1 - rate), P_MIN);
    const own = m.held.skilled[k] as number;
    if (down < pk && own > 1e-6) {
      const shares = Math.min(-sharesTo(m.b, pk, down), own);
      const proceeds = -m.b * Math.log(1 - pk + pk * Math.exp(-shares / m.b));
      const gain = proceeds * (1 - rate) - value * shares - gas;
      if (gain > (best?.gain ?? 0)) best = { k, shares: -shares, gain };
    }
  });
  return best;
}

/** mulberry32: small, seeded and the same everywhere. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
const seedOf = (text: string): number => Number(Bun.hash.crc32(text));

/** Trades with a random side, a random size and a random time between the listing and the halt. */
function noiseTrades(
  noise: NonNullable<Trading["noise"]>,
  name: string,
  budget: number,
  outcomes: number,
  [from, to]: [number, number],
): { ts: number; k: number; usdg: number }[] {
  const next = random(seedOf(`${noise.seed} ${name}`));
  const count = Math.round((noise.multiple * budget) / noise.size);
  return Array.from({ length: count }, () => ({
    ts: Math.floor(from + next() * (to - from)),
    k: Math.floor(next() * outcomes),
    usdg: -noise.size * Math.log(1 - next()),
  })).sort((a, b) => a.ts - b.ts);
}

// ------------------------------------------------------------------ the days

type Feed = { ts: number; price: number }[];

/** The last price that somebody `lag` seconds behind the feed knows. */
function priceAt(feed: Feed, ts: number): number {
  let [lo, hi] = [0, feed.length - 1];
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((feed[mid] as Feed[number]).ts <= ts) lo = mid;
    else hi = mid - 1;
  }
  return (feed[lo] as Feed[number]).price;
}

type DayInput = {
  ticker: string;
  session: DatasetSession;
  bellBefore: number;
  listedAt: number;
  /** Trading stops here: the halt, or a multiplier change before it. */
  until: number;
  feed: Feed;
};

function simulateMarket(
  day: DayInput,
  market: { kind: settlement.KindName; edges: number[]; outcome: Outcome; index: number },
  settings: Settings,
  trading: Trading,
): MarketResult {
  const { ticker, session, bellBefore, listedAt, feed } = day;
  const { openTs, closeTs, iso } = session;
  const haltTs = calendar.haltTs(session);
  const sigma = volBpsOf(ticker) / 10_000;
  const budget = Number(settings.budget) / UNIT;
  const raw = lmsr.rawPriorFast(priceAt(feed, listedAt), market.edges, sigma);
  const floored = raw.map((p) => Math.max(p, PRIOR_MIN));
  const big = floored.indexOf(Math.max(...floored));
  floored[big] = (floored[big] as number) + 1 - floored.reduce((a, p) => a + p, 0);
  const m = new Market(floored, budget, listedAt);

  const rateAt = (ts: number) => {
    const ramp = Math.min(Math.max(ts - (haltTs - RAMP), 0), RAMP) / RAMP;
    return (trading.baseFeeBps + trading.rampMaxBps * ramp) / 10_000;
  };
  const varianceLeft = (ts: number) =>
    ts < openTs
      ? 1 - trading.nightShare * ((ts - bellBefore) / (openTs - bellBefore))
      : (1 - trading.nightShare) * ((closeTs - ts) / (closeTs - openTs));
  const skilled = (ts: number) => {
    const left = sigma * trading.volFactor * Math.sqrt(varianceLeft(ts));
    const fair = lmsr.rawPriorFast(priceAt(feed, ts - trading.lag), market.edges, left);
    for (let i = 0; i < 20; i++) {
      const t = bestTrade(m, fair, rateAt(ts), trading.gas);
      if (!t) break;
      m.trade("skilled", t.k, t.shares, rateAt(ts), ts);
    }
  };

  const name = `${ticker} ${iso} ${market.index}`;
  const noise = trading.noise
    ? noiseTrades(trading.noise, name, budget, floored.length, [listedAt, haltTs])
    : [];
  const looks = new Set<number>();
  if (trading.patient) looks.add(haltTs - RAMP);
  else {
    looks.add(listedAt);
    for (const r of feed) looks.add(r.ts + trading.lag);
    for (const n of noise) looks.add(n.ts + trading.lag);
    // The volatility that is left shrinks between two rounds as well.
    for (let ts = listedAt; ts < haltTs; ts += 900) looks.add(ts);
  }
  const times = [...looks].filter((ts) => ts >= listedAt && ts < day.until).sort((a, b) => a - b);
  let n = 0;
  const uninformedUpTo = (ts: number) => {
    for (; n < noise.length && (noise[n] as { ts: number }).ts <= ts; n++) {
      const t = noise[n] as (typeof noise)[number];
      if (t.ts >= day.until) continue;
      const p = m.prices()[t.k] as number;
      // The shares that `usdg` buys, up to the highest price an outcome may have.
      const wanted = m.b * Math.log((Math.exp(t.usdg / m.b) - 1 + p) / p);
      const room = sharesTo(m.b, p, 1 - 2 * P_MIN);
      if (room > 0) m.trade("uninformed", t.k, Math.min(wanted, room), rateAt(t.ts), t.ts);
    }
  };
  for (const ts of times) {
    uninformedUpTo(ts);
    skilled(ts);
  }
  uninformedUpTo(haltTs);

  const voided = typeof market.outcome !== "number";
  // Settlement spec §8.2: a corporate action and a tie pay the opening prices, any other void the averages.
  const atOpening = market.outcome === "CORP_ACTION" || market.outcome === "TIE_ZONE";
  const pays = !voided
    ? floored.map((_, k) => (k === market.outcome ? 1 : 0))
    : atOpening
      ? floored
      : m.average(haltTs - VOID_WINDOW, haltTs);
  const owed = (held: readonly number[]) =>
    held.reduce((a, shares, k) => a + shares * (pays[k] as number), 0);
  const received = m.received();
  const payout = m.sold.reduce(
    (a, units, k) => a + (Number(units) / UNIT) * (pays[k] as number),
    0,
  );
  const fees = m.fees.skilled + m.fees.uninformed;
  const result = (who: Holder, gas: number) =>
    owed(m.held[who]) - m.spent[who] - (voided ? 0 : m.fees[who]) - gas * m.trades[who];
  return {
    ticker,
    iso,
    kind: market.kind,
    budget,
    outcome: market.outcome,
    voided,
    poolBeforeFees: received - payout,
    poolFees: voided ? 0 : fees * POOL_FEE_SHARE,
    skilled: result("skilled", trading.gas),
    uninformed: result("uninformed", 0),
    volume: m.volume,
    trades: m.trades,
    worstCase: m.worstCase,
  };
}

/** Every market of the profile's stocks over the dataset's days. Markets that the factory would not open are left out. */
export function simulate(d: Dataset, settings: Settings, trading: Trading): MarketResult[] {
  const out: MarketResult[] = [];
  const stocks = settings.stocks ?? d.manifest.tickers.map((t) => t.ticker);
  const feeds = new Map<string, Feed>();
  for (const r of replay(d, RULES, settings)) {
    const { ticker, iso } = r;
    if (!stocks.includes(ticker) || "refused" in r) continue;
    const i = d.sessions.findIndex((s) => s.iso === iso);
    const session = d.sessions[i] as DatasetSession;
    const listedAt = d.blocks.find((b) => b.iso === iso)?.listing.ts ?? 0;
    const feed =
      feeds.get(ticker) ??
      (d.rounds[ticker] ?? []).map((x) => ({ ts: x.updatedAt, price: Number(x.answer) / 1e8 }));
    feeds.set(ticker, feed);
    // Only the rounds that somebody could trade on.
    const from = feed.findLastIndex((x) => x.ts <= listedAt - trading.lag);
    const end = feed.findLastIndex((x) => x.ts < calendar.haltTs(session));
    const token = d.tokens[ticker]?.find((t) => t.iso === iso);
    const [a, b] = [token?.listing, token?.settlement];
    const changed =
      a && b && a !== "unknown" && b !== "unknown" && a.uiMultiplier !== b.uiMultiplier
        ? Number(b.effectiveAt)
        : Number.POSITIVE_INFINITY;
    const day: DayInput = {
      ticker,
      session,
      bellBefore: (d.sessions[i - 1] as DatasetSession).closeTs,
      listedAt,
      until: Math.min(calendar.haltTs(session), changed),
      feed: feed.slice(Math.max(0, from), end + 1),
    };
    const usd = (price8: string) => Number(price8) / 1e8;
    r.above.forEach((x, index) => {
      if (String(x.outcome).startsWith("SKIP_")) return;
      const market = { kind: "ABOVE" as const, edges: [usd(x.strike8)], outcome: x.outcome, index };
      out.push(simulateMarket(day, market, settings, trading));
    });
    if (r.range && r.range.edges8.length > 0) {
      const index = r.above.length;
      const { edges8, outcome } = r.range;
      const market = { kind: "RANGE" as const, edges: edges8.map(usd), outcome, index };
      out.push(simulateMarket(day, market, settings, trading));
    }
  }
  return out;
}

// ------------------------------------------------------------------ the pool over the days

/** The pool's result of each day after its part of the fees, in USDG and in the order of the days. */
export function byDay(rows: readonly MarketResult[]): { iso: string; result: number }[] {
  const days = new Map<string, number>();
  for (const r of rows) days.set(r.iso, (days.get(r.iso) ?? 0) + r.poolBeforeFees + r.poolFees);
  return [...days]
    .map(([iso, result]) => ({ iso, result }))
    .sort((a, b) => (a.iso < b.iso ? -1 : 1));
}

/** The budget gate (M8 spec §6.6): how many markets could have cost the pool more than their budget, at any moment and
 *  whatever the result, and the largest part of a budget that one could. */
export const budgetGate = (rows: readonly MarketResult[]) => ({
  markets: rows.length,
  above: rows.filter((r) => Math.min(r.worstCase, r.poolBeforeFees) < -r.budget).length,
  largest: Math.max(0, ...rows.map((r) => -Math.min(r.worstCase, r.poolBeforeFees) / r.budget)),
});

export type PoolPlan = {
  /** The least opening amount with which the pool lists on every day without a top-up. */
  needed: number;
  /** Without a top-up: the days it lists on, and the day it is too small for, if there is one. */
  lists: number;
  stopsOn: string | null;
  /** The pool at the end of those days. */
  end: number;
  /** With top-ups: before which listing, and how much. */
  topUps: { iso: string; amount: number }[];
};
export type Funding = {
  opening: number;
  /** What the pool has to hold at the listing. Under it the factory refuses every market. */
  least: number;
  /** Top-ups: whenever the pool is under `below` after a day, it is filled up to `to`. */
  below: number;
  to: number;
};

/** The pool over these days. One that does not list neither loses nor gains. */
export function poolPlan(
  days: readonly { iso: string; result: number }[],
  { opening, least, below, to }: Funding,
): PoolPlan {
  let [total, needed] = [0, least];
  for (const { result } of days) {
    needed = Math.max(needed, least - total);
    total += result;
  }
  let [pool, lists] = [opening, 0];
  while (lists < days.length && pool >= least) pool += days[lists++]?.result ?? 0;
  const topUps: PoolPlan["topUps"] = [];
  let kept = opening;
  for (const [i, { iso, result }] of days.entries()) {
    if (kept < least || (i > 0 && kept < below)) {
      topUps.push({ iso, amount: to - kept });
      kept = to;
    }
    kept += result;
  }
  return { needed, lists, stopsOn: days[lists]?.iso ?? null, end: pool, topUps };
}

/** The pool that the factory needs for a day of `markets` markets (HousePool.allocate): each budget within
 *  `maxBudgetBps` of the pool, and all of them together within `maxReservedBps`. */
export const leastPool = (s: Settings, markets: number): number => {
  const budget = Number(s.budget) / UNIT;
  return Math.max(
    (budget * 10_000) / s.maxBudgetBps,
    (budget * markets * 10_000) / s.maxReservedBps,
  );
};
