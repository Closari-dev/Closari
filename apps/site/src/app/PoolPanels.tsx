// The pool page's information panels (M8c): opening progress, return, its source, the risks and the details.
import { poolCopy } from "@closari/core";
import type { Pool } from "../live/api/types.ts";
import { bpsToPct, etDateTime, formatShares, formatUsdg } from "../live/format.ts";
import { lossView, navPerShareText, openingView, returnLines } from "../live/lp.ts";
import { type Figure, Figures, Panel } from "./PageParts.tsx";

function OpeningProgress({ view }: { view: NonNullable<ReturnType<typeof openingView>> }) {
  return (
    <>
      <p className="live-opening-lead">
        {view.reached
          ? `The pool has reached the opening amount of ${formatUsdg(view.amount)}. No market is listed yet.`
          : `Markets open when the pool reaches ${formatUsdg(view.amount)}.`}
      </p>
      <progress
        className="live-progress"
        max={100}
        value={view.percent}
        aria-label="Opening amount reached"
      />
      <p className="live-opening-now">
        <b>{formatUsdg(view.held)}</b> so far, {view.percent}% of the opening amount
      </p>
    </>
  );
}

export function Opening({ pool }: { pool: Pool }) {
  const view = openingView(pool.opening);
  if (!view) return null;
  return (
    <Panel title="Opening" className="live-opening">
      <OpeningProgress view={view} />
      <p className="live-note">
        The opening has no date, and the amount may not be reached. Until markets open you can
        withdraw at any time: at once, less the {bpsToPct(pool.limits.exitFeeBps)} exit fee, or
        through the queue with no fee, which takes at least 24 hours.
      </p>
    </Panel>
  );
}

/** The risks and the delay in force, above the deposit button. */
export function DepositRisk({ pool }: { pool: Pool | null }) {
  return (
    <div className="live-risk live-prose">
      <p>
        <b>You can lose part or all of a deposit.</b> The pool return can be negative, and no
        insurance covers it. {poolCopy.CONTRACT_REVIEW}
      </p>
      <p>{poolCopy.EXITS_SHIFT_RISK}</p>
      <p>
        While markets hold reserved budgets, a withdrawal can have to wait in the queue. If the
        issuer of USDG pauses the coin, nobody can deposit or withdraw until it resumes.
      </p>
      {pool && <p>{poolCopy.delayText(pool.timelock.minDelaySeconds)}</p>}
    </div>
  );
}

export function PoolReturn({ pool }: { pool: Pool }) {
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
      <p className="live-note">
        The change in the value of a pool share between two moments when every traded market was
        settled, after fees and after what traders won and lost. It is a past result for those days,
        not a forecast. No rate is promised.
      </p>
    </Panel>
  );
}

function Source() {
  return (
    <Panel title="Where it comes from">
      <div className="live-prose">
        <p>
          The pool receives 80% of the trading fees of every market that resolves. A voided market
          gives its fees back to the traders.
        </p>
        <p>
          The pool is the other side of every trade. What traders win comes out of the pool. What
          they lose stays in it.
        </p>
        <p>
          Nothing is paid out on its own. The result changes the value of a pool share, and you
          receive it when you withdraw.
        </p>
      </div>
    </Panel>
  );
}

export function Loss({ pool }: { pool: Pool }) {
  const loss = lossView(pool);
  return (
    <Panel title="What the pool can lose">
      {loss ? (
        <>
          <ul className="live-change-list">
            <li>
              <span>The most the pool can lose in a day at today's size</span>
              <b>{formatUsdg(loss.budget)}</b>
            </li>
          </ul>
          <p className="live-note">
            The budgets of the {loss.markets} markets listed for {loss.date}, added up
            {loss.percent === null ? "" : `: ${loss.percent}% of the USDG in the pool now`}. A
            market can cost the pool its budget and no more.
          </p>
        </>
      ) : (
        <p className="live-empty">
          No market has been listed yet, so no budget is reserved. Once markets are listed, this
          shows the most a day can cost the pool.
        </p>
      )}
      <div className="live-prose">
        <p>
          The pool return can be negative, on one day and over a month: many markets can lose on the
          same day. No insurance covers the pool. {poolCopy.CONTRACT_REVIEW}
        </p>
        <p>{poolCopy.EXITS_SHIFT_RISK}</p>
        <p>
          A market is listed only while all reserved budgets stay within{" "}
          {bpsToPct(pool.limits.maxReservedBps)} of the pool. Reserved USDG cannot be withdrawn: an
          instant withdrawal can be refused, and a queued one can wait until the markets settle.
        </p>
        <p>
          A change to the contracts' settings can raise these limits, the exit fee and the size of
          new markets, within caps fixed in the code. It cannot take your pool shares. A shorter
          delay leaves you less time to withdraw before a change.
        </p>
      </div>
    </Panel>
  );
}

function figures(p: Pool): Figure[] {
  const rows: Figure[] = [
    ["Free cash", formatUsdg(BigInt(p.freeCash))],
    ["Reserved for live markets", formatUsdg(BigInt(p.reserved))],
    ["NAV, instant basis", formatUsdg(BigInt(p.navInstant))],
    ["NAV, deposit basis", formatUsdg(BigInt(p.navDeposit))],
    ["NAV per share, instant basis", navPerShareText(p.navPerShareInstant)],
    ["NAV per share, deposit basis", navPerShareText(p.navPerShareDeposit)],
    ["Pool shares outstanding", formatShares(BigInt(p.totalSupply))],
    ["Max budget per market, of instant NAV", bpsToPct(p.limits.maxBudgetBps)],
    ["Max reserved, of instant NAV", bpsToPct(p.limits.maxReservedBps)],
    ["Exit fee, instant withdrawal", bpsToPct(p.limits.exitFeeBps)],
    ["Queue head", `Request #${p.queue.head}`],
    ["Queue length", `${p.queue.length} requests`],
    ["Queued shares", formatShares(BigInt(p.queue.queuedShares))],
    ["Queue estimate at instant NAV", formatUsdg(BigInt(p.queue.estimate))],
    ["Owed payouts, all accounts", formatUsdg(BigInt(p.queue.owedTotal))],
  ];
  if (p.depositFreezeFrom !== null && Number.isSafeInteger(p.depositFreezeFrom))
    rows.push(["Deposit freeze from", etDateTime(p.depositFreezeFrom)]);
  return rows;
}

/** The panels after the forms, in the page's order: return, source, risks, details. */
export function PoolInfo({ pool }: { pool: Pool }) {
  return (
    <>
      <PoolReturn pool={pool} />
      <Source />
      <Loss pool={pool} />
      <Panel title="Details">
        <Figures rows={figures(pool)} />
        <p className="live-note">
          The instant basis counts every open market at its worst case for the pool, the deposit
          basis at its best case. Read at block {pool.block}.
        </p>
      </Panel>
    </>
  );
}
