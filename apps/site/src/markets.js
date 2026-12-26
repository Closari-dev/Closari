import { LAUNCH_STOCKS } from "@closari/core/chain";

/** One stock as the pages show it. */
const asset = ([ticker, name, sector, strike, chance, multiplier, color, volBps], index) => ({
  ticker,
  name,
  sector,
  strike,
  chance,
  multiplier,
  color,
  volBps, // the daily volatility behind the opening prices
  index,
  issuer:
    {
      SPY: "SPDR S&P 500 ETF Trust",
      QQQ: "Invesco QQQ Trust",
      GOOGL: "Alphabet Class A",
      MU: "Micron Technology",
    }[ticker] || name,
  art: "/art/" + ticker.toLowerCase() + ".webp",
  sculpture: "/issuer-reliefs/" + ticker.toLowerCase() + ".png",
  logo: "/tokens/" + ticker.toLowerCase() + ".png",
});
export const universe = [
  ["NVDA", "NVIDIA", "Semiconductors", 190, 0.62, 1.000775, "#fa5636", 300],
  ["TSLA", "Tesla", "Automotive", 400, 0.46, 1, "#e8ab43", 380],
  ["SPY", "S&P 500", "Index ETF", 680, 0.53, 1.001718, "#8edbc2", 100],
  ["AAPL", "Apple", "Consumer technology", 260, 0.57, 1, "#eab7ba", 160],
  ["AMD", "AMD", "Semiconductors", 225, 0.48, 1, "#7f8ff2", 320],
  ["QQQ", "Nasdaq 100", "Index ETF", 600, 0.55, 1, "#c99976", 125],
  ["META", "Meta", "Communications", 650, 0.51, 1, "#7cd7bf", 220],
  ["MSFT", "Microsoft", "Software", 520, 0.59, 1, "#8cc7fa", 140],
  ["AMZN", "Amazon", "Consumer technology", 230, 0.54, 1, "#ffc28b", 190],
  ["GOOGL", "Alphabet", "Communications", 290, 0.58, 1, "#94b2f6", 175],
  ["PLTR", "Palantir", "Software", 170, 0.47, 1, "#adbaa1", 410],
  ["MU", "Micron", "Semiconductors", 235, 0.52, 1, "#ada4df", 320],
].map(asset);
/** Stocks of the launch that the paper desk does not have. Their pictures are the project's own drawings and letters, not the
 *  companies' logos (`drawn`). The prices and chances are the paper desk's fields and stand on no page. */
export const launchOnly = [
  ["INTC", "Intel", "Semiconductors", 30, 0.5, 1, "#3f9c7c", 350],
  ["MSTR", "Strategy", "Bitcoin treasury", 200, 0.5, 1, "#7a75c8", 580],
].map((row, i) => ({ ...asset(row, universe.length + i), drawn: true }));


export const formats = ["Strike", "Range"];
// The paper desk's frozen moment, Wed 2026-11-18 07:42 ET, and that day's three moments (unix seconds).
const utc = (day, hour, minute) => Date.UTC(2026, 10, day, hour, minute) / 1000;
export const sampleNow = utc(18, 12, 42);
export const sampleDay = {
  state: "TRADING",
  createdTs: utc(17, 21, 12),
  haltTs: utc(18, 14, 30),
  closeTs: utc(18, 21, 0),
};
export const price = (value) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(value);
export const money = (value) =>
  new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
// The launch strike template (Chainlink settlement spec C13), in bps from the reference; +1.5% by default.
export const strikeLevels = [-500, -300, -150, 150, 300, 500];
export const defaultLevel = 150;
// One trading day of the launch template: every strike level and one range market on each token.
export const dailyMarkets = universe.length * (strikeLevels.length + 1);
export const pctOffset = (level) =>
  (level > 0 ? "+" : "−") + Math.abs(level / 100) + "%";

// The launch (infra/launch/manifest.example.json): one market a stock, on the strike at the price of the listing.
export const launch = {
  budget: 2,
  pool: 100,
  // What a strike is rounded to: 0.50, and 0.10 for the stocks with a finer step.
  tick: 0.5,
  fineTick: 0.1,
  fine: ["INTC", "MSTR"],
  tickers: LAUNCH_STOCKS.map((s) => s.ticker),
  symbols: LAUNCH_STOCKS.map((s) => s.symbol),
  // Of the pool: what all open markets together, and one of them, can hold (HousePool.limits).
  allPct: 20,
  onePct: 5,
  // When the owner plans to set the full base fee: so many weeks after the first trading day. The day itself stands in no text,
  // because it moves with the launch. Nothing on the chain does it by itself.
  fullFeeBps: 50,
  fullFeeWeeks: 2,
};
export const launchAssets = launch.tickers.map((t) =>
  [...universe, ...launchOnly].find((a) => a.ticker === t),
);
/** Every stock that a page can show, the launch's first. */
export const allAssets = [...launchAssets, ...universe.filter((a) => !launchAssets.includes(a))];
export const baseFeeBps = 25;
// The paper desk is another, larger template, and says so wherever it shows a size.
export const marketBudget = 140;
export const paperTemplate = `The paper desk uses another template: seven markets a stock with ${marketBudget} USDC each. The launch has one market a stock with ${launch.budget} USDC.`;
/** The most that the markets of a launch day can use of the pool. */
export const dayBudget = launch.budget * launch.tickers.length;
export const joined = (names) => names.slice(0, -1).join(", ") + " and " + names.at(-1);
/** To what the strikes of the launch are rounded, in words. */
export const rounding = `rounded to ${launch.tick.toFixed(2)}, or to ${launch.fineTick.toFixed(2)} for ${joined(launch.fine)}`;
export const percent = (bps) => (bps / 100).toFixed(2) + "%";

// The contract's opening prices and depth (PriorMath.sol): the chance of each outcome from the price at listing and the
// daily volatility, none under 2%, and b = budget / ln(1 / lowest). b stays as it was at listing when prices move.
const normal = (x) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail =
    (Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)) *
    t *
    (0.31938153 +
      t *
        (-0.356563782 +
          t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x < 0 ? tail : 1 - tail;
};
export function openingPrices(reference, edges, volBps) {
  const vol = volBps / 10000;
  const above = edges.map((edge) =>
    normal((Math.log(reference / edge) - (vol * vol) / 2) / vol),
  );
  const prices = [1, ...above].map((p, i) =>
    Math.max(0.02, p - (above[i] ?? 0)),
  );
  const largest = prices.indexOf(Math.max(...prices));
  prices[largest] += 1 - prices.reduce((sum, p) => sum + p, 0);
  return prices;
}
export const depth = (budget, opening) =>
  budget / Math.log(1 / Math.min(...opening));

// The NVDA vignette in the brief specifies a $190 strike. This paper listing
// price makes $190 its +1.5% strike. All sample listings use a one-cent tick.
const tickPrice = (reference, bps) =>
  Math.floor((Math.round(reference * 100) * (10000 + bps) + 5000) / 10000) /
  100;
export function contract(asset, format, listing = "example") {
  const { ticker, chance, multiplier } = asset;
  const listingPrice = ticker === "NVDA" ? 187.19 : asset.strike;
  const old = listing === "example";
  const offset =
    format === "Strike" && !old
      ? strikeLevels.includes(listing)
        ? listing
        : defaultLevel
      : null;
  const reference = old ? asset.strike : listingPrice;
  const strike =
    offset !== null
      ? tickPrice(reference, offset)
      : format === "Range"
        ? reference
        : asset.strike;
  // The launch template's range edges (Chainlink settlement spec C13): three intervals.
  const boundaries = [-150, 150].map((level) => tickPrice(reference, level));
  const yes =
    offset === null
      ? chance
      : 1 /
        (1 +
          Math.exp(
            -Math.log(chance / (1 - chance)) + (offset - defaultLevel) / 160,
          ));
  const dailyAlias =
    format === "Strike"
      ? ticker === "NVDA" && (old || offset === defaultLevel)
      : asset.strike === listingPrice;
  const identity =
    old || dailyAlias
      ? ticker + "|" + format
      : ticker + "|" + format + "|" + (offset ?? "daily");
  const archived = old && !dailyAlias;
  const rangeLabels = [
    "< " + price(boundaries[0]),
    price(boundaries[0]) + " – " + price(boundaries[1]),
    "≥ " + price(boundaries[1]),
  ];
  const labels = format === "Range" ? rangeLabels : ["Yes", "No"];
  // $190 is NVDA's +1.5% strike, so its market opened from the listing price.
  const opening = openingPrices(
    format === "Strike" && ticker === "NVDA" ? listingPrice : reference,
    format === "Range" ? boundaries : [strike],
    asset.volBps,
  );
  // A range still stands at its opening prices; a strike has moved since.
  const probabilities = format === "Range" ? opening : [yes, 1 - yes];
  const question =
    format === "Range"
      ? "Where will " + ticker + " close?"
      : "Will " + ticker + " close above " + price(strike) + "?";
  return {
    asset,
    format,
    id: identity,
    listing,
    offset,
    strike,
    reference,
    archived,
    labels,
    probabilities,
    question,
    b: depth(marketBudget, opening),
    equivalent: strike / multiplier,
    boundaries,
  };
}
/** The launch market of the examples: NVDA, listed at $187.19, so its strike is $187.00. */
export function launchMarket() {
  const paper = contract(universe[0], "Strike");
  const reference = 187.19;
  const strike = Math.round(reference / launch.tick) * launch.tick;
  const [no, yes] = openingPrices(reference, [strike], paper.asset.volBps);
  return {
    ...paper,
    id: "launch",
    strike,
    reference,
    question: "Will NVDA close above " + price(strike) + "?",
    probabilities: [yes, no],
    b: depth(launch.budget, [no, yes]),
    equivalent: strike / paper.asset.multiplier,
  };
}
/** The worked example of the texts, in their words: two Yes shares of the launch market on NVDA, as the first order. Worked out
 *  here, so that a text cannot keep the numbers of an earlier launch; test/unit/example.test.ts holds them against the contract. */
export const example = (() => {
  const m = launchMarket();
  const q = quote(m, [], 0, 2, "Buy");
  const [yes, no] = m.probabilities;
  const cents = (p) => Math.round(p * 100) + "¢";
  // Shares for 1 USDC: b ln(1 + (e^(1/b) - 1) / p).
  const one = m.b * Math.log1p(Math.expm1(1 / m.b) / yes);
  const [oneAfter] = chances(m, [one, 0]);
  const tie = 2 * yes;
  return {
    yes: cents(yes),
    no: cents(no),
    yesUsdc: yes.toFixed(2),
    cost: money(q.value),
    fee: q.fee.toFixed(4),
    total: money(q.total),
    average: cents(q.average),
    after: (q.priceAfter * 100).toFixed(1) + "¢",
    gain: money(2 - q.total),
    tie: money(tie),
    tieLess: money(q.value - tie),
    // At 9:30 ET the extra fee is at its full 2.50%.
    lateFee: money(Math.ceil(q.value * (baseFeeBps + 250) * 100) / 1e6),
    shares: m.b.toFixed(1),
    afterOneUsdc: cents(oneAfter),
  };
})();
export function marketPath(market, outcome) {
  const params = new URLSearchParams();
  if (market.format !== "Strike") params.set("format", market.format);
  if (market.archived) params.set("series", "example");
  else if (market.offset !== null && market.offset !== defaultLevel)
    params.set("level", String(market.offset));
  if (outcome !== undefined) params.set("outcome", String(outcome));
  const query = params.toString();
  // A live build gives /terminal to the live desk and keeps this one at /paper, so links on /paper stay there.
  const desk = globalThis.location?.pathname.startsWith("/paper")
    ? "/paper/"
    : "/terminal/";
  return (
    desk + market.asset.ticker.toLowerCase() + (query ? "?" + query : "")
  );
}
export function chances(market, inventory = []) {
  const weights = market.probabilities.map(
    (p, i) => Math.log(p) + (inventory[i] || 0) / market.b,
  );
  const max = Math.max(...weights),
    exp = weights.map((x) => Math.exp(x - max)),
    sum = exp.reduce((a, b) => a + b, 0);
  return exp.map((value) => value / sum);
}
export function quote(market, inventory, outcome, quantity, side) {
  if (
    // The paper desk trades whole shares; the launch example shows parts of one.
    !(market.id === "launch" ? Number.isFinite : Number.isSafeInteger)(quantity) ||
    quantity <= 0 ||
    quantity > 25000 ||
    !Number.isInteger(outcome) ||
    outcome < 0 ||
    outcome >= market.labels.length
  )
    return null;
  const p = chances(market, inventory)[outcome],
    delta = side === "Buy" ? quantity : -quantity;
  const value = Math.abs(
    market.b * Math.log1p(p * Math.expm1(delta / market.b)),
  );
  const quantities = market.labels.map(
    (_, i) => (inventory?.[i] || 0) + (i === outcome ? delta : 0),
  );
  const after = chances(market, quantities);
  const fee = Math.ceil((value * baseFeeBps * 1e6) / 10000) / 1e6;
  return {
    value,
    fee,
    total: side === "Buy" ? value + fee : value - fee,
    average: value / quantity,
    priceAfter: after[outcome],
    outsideLimits: after.some((p) => p < 0.001 || p > 0.999),
  };
}
export const bankStart = 10000;
const storageKey = "closari.paper.v3"; // v3: launch size and fee; v2: three-interval ranges
export function accountState(trades) {
  let cash = bankStart;
  const positions = {},
    inventories = {};
  const accepted = [];
  for (const t of trades) {
    const a = universe.find((a) => a.ticker === t?.ticker);
    if (
      !a ||
      !formats.includes(t.format) ||
      !["Buy", "Sell"].includes(t.side) ||
      !Number.isInteger(t.outcome)
    )
      continue;
    if (
      t.listing !== undefined &&
      !(
        t.listing === "example" ||
        (t.format === "Strike"
          ? strikeLevels.includes(t.listing)
          : t.listing === "daily")
      )
    )
      continue;
    const m = contract(a, t.format, t.listing),
      inv = inventories[m.id] || Array(m.labels.length).fill(0);
    const key = m.id + "|" + t.outcome,
      pos = positions[key] || { market: m, outcome: t.outcome, shares: 0 };
    const q = quote(m, inv, t.outcome, t.quantity, t.side);
    if (q && t.listing === undefined) {
      q.fee = (q.value * baseFeeBps) / 10000;
      q.total = t.side === "Buy" ? q.value + q.fee : q.value - q.fee;
    }
    if (
      !q ||
      (t.listing !== undefined && q.outsideLimits) ||
      (t.side === "Buy" ? cash < q.total : pos.shares < t.quantity)
    )
      continue;
    const sign = t.side === "Buy" ? 1 : -1;
    cash -= sign * q.total;
    inv[t.outcome] += sign * t.quantity;
    inventories[m.id] = inv;
    positions[key] = { ...pos, shares: pos.shares + sign * t.quantity };
    accepted.push({ ...t, market: m, total: q.total, fee: q.fee });
  }
  return { cash, positions, inventories, trades: accepted };
}
export function readTrades() {
  try {
    const t = JSON.parse(localStorage.getItem(storageKey) || "[]");
    return Array.isArray(t) ? t : [];
  } catch {
    return [];
  }
}
export function saveTrades(trades) {
  localStorage.setItem(storageKey, JSON.stringify(trades));
}
export function historyPoints(
  asset,
  format,
  outcome,
  interval,
  last,
  listing = "example",
) {
  const market = contract(asset, format, listing),
    length = 313;
  const paths = market.labels.map((_, index) => {
    let seed =
      (asset.index + 2) * 9791 + formats.indexOf(format) * 417 + index * 701;
    const series = [];
    let walk = 0;
    for (let minute = 0; minute < length; minute++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      walk = 0.977 * walk + (seed / 4294967296 - 0.5) * 0.048;
      series.push(walk + Math.sin(minute * 0.049 + index) * 0.074);
    }
    const end = series.at(-1);
    return series.map(
      (v, minute) =>
        market.probabilities[index] *
        Math.exp(
          v - end + (index === 0 ? -1 : 1) * (length - 1 - minute) * 0.0004,
        ),
    );
  });
  const values = paths[outcome].map(
    (v, i) => v / paths.reduce((sum, series) => sum + series[i], 0),
  );
  values[values.length - 1] = last;
  const minutes = interval === "1H" ? 60 : interval === "3H" ? 180 : 312;
  return values.slice(-minutes - 1);
}
