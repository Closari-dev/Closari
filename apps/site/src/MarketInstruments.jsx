import React from "react";
import {
  chances,
  baseFeeBps,
  contract,
  marketPath,
  marketBudget,
  paperTemplate,
  money,
  percent,
  pctOffset,
  price,
  strikeLevels,
  sampleNow,
} from "./markets";
import { clockPoints, dayProgress } from "./live/clock.ts";
import { etTime } from "./live/format.ts";

export function StrikeBoard({ market, account }) {
  return (
    <nav className="strike-board" aria-label="Daily strike markets">
      <div className="instrument-label">
        <span>Strike ladder</span>
        <span>Token price at listing {price(market.reference)}</span>
      </div>
      <div className="strike-keys">
        {strikeLevels.map((level) => {
          const m = contract(market.asset, "Strike", level);
          const p = chances(m, account.inventories[m.id])[0];
          return (
            <a
              key={level}
              href={marketPath(m)}
              aria-current={market.id === m.id ? "page" : undefined}
              aria-label={
                pctOffset(level) +
                " strike, " +
                price(m.strike) +
                " per token, approximately " +
                price(m.equivalent) +
                " per share"
              }
            >
              <span className="strike-offset">{pctOffset(level)}</span>
              <strong>{price(m.strike)}</strong>
              <small>≈ {price(m.equivalent)}/sh</small>
              <i aria-hidden="true">
                <b style={{ width: p * 100 + "%" }} />
              </i>
            </a>
          );
        })}
      </div>
    </nav>
  );
}

export function ExecutionPreview({ before, q }) {
  if (!q) return null;
  const delta = (q.priceAfter - before) * 100;
  return (
    <div className="execution-preview">
      <div>
        <span className="ticket-label">Quote after order</span>
        <strong>{(q.priceAfter * 100).toFixed(2)}¢</strong>
      </div>
      <span className="impact-gauge" aria-hidden="true">
        <i style={{ width: before * 100 + "%" }} />
        <b style={{ left: q.priceAfter * 100 + "%" }} />
      </span>
      <div className="impact-caption">
        <span>Now {(before * 100).toFixed(2)}¢</span>
        <span>
          {delta > 0 ? "+" : ""}
          {delta.toFixed(2)}¢ impact
        </span>
      </div>
    </div>
  );
}

/** The three moments of a market's life on a line, in ET and on the reader's own clock. */
export function MarketClock({ market, now }) {
  return (
    <>
      <div className="session-line">
        <i style={{ width: dayProgress(now, market) * 100 + "%" }} />
      </div>
      <div className="clock-points">
        {clockPoints(market).map((p) => (
          <span key={p.label}>
            <b>{p.time}</b>
            {p.label}
            {p.local && <small>{p.local} your time</small>}
          </span>
        ))}
      </div>
    </>
  );
}

export function SessionStrip({ account }) {
  const positions = Object.values(account.positions).filter(
    (p) => p.shares > 0,
  );
  const mark = positions.reduce(
    (total, p) =>
      total +
      chances(p.market, account.inventories[p.market.id])[p.outcome] * p.shares,
    0,
  );
  return (
    <section className="account-strip" aria-label="Paper account and session">
      <div className="session-indicator">
        <i />
        <span>Paper session</span>
        <strong>
          {etTime(sampleNow).replace(" ET", "")} <small>ET</small>
        </strong>
        <small>Nov 18, 2026 · frozen</small>
      </div>
      <dl>
        <div>
          <dt>Available cash</dt>
          <dd>
            {money(account.cash)} <small>USDC</small>
          </dd>
        </div>
        <div>
          <dt>Position value</dt>
          <dd>
            {money(mark)} <small>USDC</small>
          </dd>
        </div>
        <div>
          <dt>Paper fills</dt>
          <dd>{String(account.trades.length).padStart(2, "0")}</dd>
        </div>
      </dl>
    </section>
  );
}

export function MarketTerms({ market, account }) {
  const { asset, format } = market;
  const fills = account.trades.filter(
    (t) =>
      t.ticker === asset.ticker &&
      t.format === format &&
      contract(asset, t.format, t.listing).id === market.id,
  );
  const volume = fills.reduce(
    (total, t) =>
      total + (t.side === "Buy" ? t.total - t.fee : t.total + t.fee),
    0,
  );
  return (
    <div className="market-terms">
      <dl>
        {[
          ["Paper market budget", money(marketBudget) + " USDC"],
          ["Liquidity parameter", money(market.b) + " shares"],
          ["Paper volume", money(volume) + " USDC"],
          ["Listing multiplier", asset.multiplier.toFixed(6) + "×"],
          ["Base fee at 07:42", percent(baseFeeBps)],
          ["Extra fee", "09:00–09:30 ET"],
        ].map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p>
        {paperTemplate} In the last 30 minutes of trading an extra fee rises to 2.50%. Staking
        discounts apply only to the base fee.
      </p>
      {format === "Range" && (
        <p>
          Token edges {market.boundaries.map(price).join(" · ")}. Equivalent
          share prices{" "}
          {market.boundaries
            .map((edge) => price(edge / asset.multiplier))
            .join(" · ")}
          .
        </p>
      )}
      <a href="/field/liquidity">How the pool funds this market ↗</a>
    </div>
  );
}

export function SettlementStatus() {
  return (
    <div className="proof-panel">
      <div className="proof-heading">
        <span className="status-lamp" />
        Trading, waiting for the close <small>Paper session</small>
      </div>
      <dl>
        {[
          ["Chainlink round at the bell", "Due at 16:00 ET"],
          ["Round after the bell", "Pending"],
          ["Claimable / deferred", "0.00 / 0.00 USDC"],
        ].map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p>
        The closing record names the last Chainlink round written at or
        before the bell and the round after it. The price is the Chainlink
        price at the bell, usually within 0.5% of the exchange’s closing price;
        a strike or edge within 0.5% of the settlement price voids the market. Trading ends at 9:30 ET and the result comes after
        the close, so at this moment of the sample day both are pending.
      </p>
      <a href="/docs/settlement">Read the settlement rules ↗</a>
    </div>
  );
}
