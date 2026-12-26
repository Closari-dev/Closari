// The pool page's information panels: its size and cap, its result since the launch, how payouts are covered, the
// settings and the details.
import { poolCopy } from "@closari/core";
import type { Pool } from "../live/api/types.ts";
import { bpsChange, bpsToPct, formatShares, formatUsdg } from "../live/format.ts";
import { lossView, navPerShareText, returnLines } from "../live/lp.ts";
import { type Figure, Figures, Panel } from "./PageParts.tsx";
import { AddressText } from "./RecordParts.tsx";

const capText = (cap: string | null): string =>
  cap === null ? "Not read" : cap === "0" ? "Deposits are closed" : formatUsdg(BigInt(cap));

/** What a pool share is worth now beside the launch; bookings of the team are left out of the result by the API. */
function SharePrice({ p }: { p: Pool["sharePrice"] }) {
  if (p.launch === null || p.now === null) return null;
  return (
    <p className="live-note">
      One pool share was worth {navPerShareText(p.launch)} at the launch and is worth{" "}
      {navPerShareText(p.now)} now, before the exit fee.
      {p.changeBps !== null &&
        ` Without money that the team added for no shares, that is ${bpsChange(p.changeBps)}.`}
    </p>
  );
}

function Size({ pool }: { pool: Pool }) {
  const loss = lossView(pool);
  const rows: [string, string][] = [
    ["Size of the pool", formatUsdg(BigInt(pool.freeCash) + BigInt(pool.reserved))],
    ["Reserved for open markets", formatUsdg(BigInt(pool.reserved))],
    ["Cap for the whole pool", capText(pool.deposits.cap)],
    [
      "Room for deposits",
      pool.deposits.room === null ? "Not read" : formatUsdg(BigInt(pool.deposits.room)),
    ],
    ["The most a day can cost the pool", loss ? formatUsdg(loss.budget) : "No market listed yet"],
  ];
  return (
    <Panel title="Size">
      <ul className="live-change-list">
        {rows.map(([label, value]) => (
          <li key={label}>
            <span>{label}</span>
            <b>{value}</b>
          </li>
        ))}
      </ul>
      {loss && (
        <p className="live-note">
          The last figure adds up the budgets of the {loss.markets} markets listed for {loss.date}
          {loss.percent === null ? "" : `, ${loss.percent}% of the pool now`}. A market can cost the
          pool its budget and no more.
        </p>
      )}
    </Panel>
  );
}

function PoolReturn({ pool }: { pool: Pool }) {
  return (
    <Panel title="Pool return" className="live-changes">
      <ul className="live-change-list">
        {returnLines(pool.poolReturn).map((l) => (
          <li key={l.label}>
            <span>
              {l.label}: <b className={l.negative ? "live-negative" : undefined}>{l.value}</b>
            </span>
            {l.span && <small>{l.span}</small>}
          </li>
        ))}
      </ul>
      <SharePrice p={pool.sharePrice} />
      <p className="live-note">
        The pool's result between two moments when every traded market was settled: 80% of the
        trading fees, minus what traders won, plus what they lost. It is a past result for those
        days, not a forecast.
      </p>
    </Panel>
  );
}

function Payouts() {
  return (
    <Panel title="Where a payout comes from">
      <div className="live-prose">
        <p>
          Each market holds its own USDC from the moment it is listed: a budget from the pool, and
          what traders pay for their shares. That covers every winning share, so a payout does not
          wait for the pool.
        </p>
        <p>
          The pool can lose on a day, and many markets can lose on the same day. That is the pool's
          loss: a winning share still pays 1 USDC.
        </p>
      </div>
    </Panel>
  );
}

function Contracts({ pool }: { pool: Pool }) {
  return (
    <Panel title="Contracts and settings">
      <div className="live-prose">
        <p>
          <b>{poolCopy.CONTRACT_REVIEW}</b>
        </p>
        <p>
          {pool.funding.depositor === null ? (
            "The team's own address, which the cap does not bind, could not be read from the chain."
          ) : (
            <>
              The team's own address, which the cap does not bind:{" "}
              <AddressText address={pool.funding.depositor} />
            </>
          )}
        </p>
        <p>{poolCopy.delayText(pool.timelock.minDelaySeconds)}</p>
        <p>
          A change can set the pool's limits and the fees and sizes of new markets, within caps
          fixed in the code. It cannot change the fees of a market that is already listed.
        </p>
        <p>{poolCopy.POWERS}</p>
      </div>
    </Panel>
  );
}

function figures(p: Pool): Figure[] {
  return [
    ["Free cash", formatUsdg(BigInt(p.freeCash))],
    ["Reserved for open markets", formatUsdg(BigInt(p.reserved))],
    ["NAV, open markets at their worst case", formatUsdg(BigInt(p.navInstant))],
    ["NAV, open markets at their best case", formatUsdg(BigInt(p.navDeposit))],
    ["NAV per share, worst case", navPerShareText(p.navPerShareInstant)],
    ["NAV per share, best case", navPerShareText(p.navPerShareDeposit)],
    ["Pool shares outstanding", formatShares(BigInt(p.totalSupply))],
    ["Max budget per market, of the worst-case NAV", bpsToPct(p.limits.maxBudgetBps)],
    ["Max reserved, of the worst-case NAV", bpsToPct(p.limits.maxReservedBps)],
    ["Exit fee, instant withdrawal", bpsToPct(p.limits.exitFeeBps)],
    ["Queued withdrawals", `${p.queue.length} requests`],
    ["Queued shares", formatShares(BigInt(p.queue.queuedShares))],
    ["Queue estimate at the worst-case NAV", formatUsdg(BigInt(p.queue.estimate))],
    ["Owed payouts, all accounts", formatUsdg(BigInt(p.queue.owedTotal))],
  ];
}

export function PoolInfo({ pool }: { pool: Pool }) {
  return (
    <div className="live-pool-info">
      <Size pool={pool} />
      <PoolReturn pool={pool} />
      <Payouts />
      <Contracts pool={pool} />
      <Panel title="Details" className="live-pool-wide">
        <Figures rows={figures(pool)} />
        <p className="live-note">Read at block {pool.block}.</p>
      </Panel>
    </div>
  );
}
