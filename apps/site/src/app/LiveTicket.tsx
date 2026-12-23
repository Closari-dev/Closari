import { useEffect, useState } from "react";
import { InstrumentIcon } from "../InstrumentIcon.jsx";
import { createApiClient } from "../live/api/client.ts";
import type { Quote } from "../live/api/types.ts";
import type { MarketCheck } from "../live/chain/settings.ts";
import { resultText, tradingEnded } from "../live/clock.ts";
import {
  apiBlockTs,
  feeShare,
  laterTs,
  NETWORK,
  priceAfter,
  quoteRequest,
  readSlippage,
  saveSlippage,
  slippageFromInput,
  ticketClock,
  ticketReason,
  wadToFraction,
} from "../live/desk.ts";
import {
  etWithLocal,
  formatShares,
  formatUsdg,
  parseWholeShares,
  wadToCents,
} from "../live/format.ts";
import { geoBlockedText } from "../live/geo.ts";
import { type MarketView, outcomeButtons } from "../live/markets.ts";
import { maxTotalFor, SLIPPAGE_MAX_BPS, SLIPPAGE_MIN_BPS } from "../live/tx/order.ts";
import { ExecutionPreview } from "../MarketInstruments.jsx";
import { Icon } from "../shared.jsx";
import { useLive } from "./context.ts";
import NetworkGuard from "./NetworkGuard.tsx";

export type Side = "buy" | "sell";
export type Review = {
  side: Side;
  outcome: number;
  shares: bigint;
  quote: Quote;
  slippageBps: number;
};

const QUICK = [10, 50, 100, 250] as const;
const DEBOUNCE_MS = 300;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Heading({ stamp }: { stamp: string }) {
  return (
    <div className="ticket-heading">
      <h2>
        <InstrumentIcon name="ticket" size={23} />
        Order ticket
      </h2>
      <span className="paper-stamp">{stamp}</span>
    </div>
  );
}

/** The ticket between the end of trading and the result: nothing to fill in, what comes next, and the way on. */
export function EndedTicket({
  view,
  blockTs,
  outcome,
  held,
  next,
  stamp,
  zone,
}: {
  view: MarketView;
  blockTs: number;
  outcome: number;
  held: bigint | null;
  next: { date: string; href: string } | null;
  stamp: string;
  zone?: string;
}) {
  return (
    <aside id="live-order" className="ticket" tabIndex={-1} aria-label="Order ticket">
      <Heading stamp={stamp} />
      <div className="live-desk-ended" role="status">
        <h3>Trading has ended</h3>
        <p>{resultText(view, blockTs, zone)}</p>
        <p>
          You can no longer buy or sell in this market. Your shares stay as they are until the
          result.
        </p>
      </div>
      {held !== null && held > 0n && (
        <div className="ticket-balance">
          <span>You hold, {view.labels[outcome]}</span>
          <b>{formatShares(held)} shares</b>
        </div>
      )}
      {next ? (
        <a className="ticket-cta" href={next.href}>
          <span>Markets for {next.date}</span>
          <Icon name="arrow" />
        </a>
      ) : (
        <p className="live-desk-note">The next day's markets open after the result.</p>
      )}
    </aside>
  );
}

export default function LiveTicket({
  view,
  blockTs,
  outcome,
  setOutcome,
  check,
  held,
  next,
  refresh,
  notice,
  onReview,
}: {
  view: MarketView;
  blockTs: number | null;
  outcome: number;
  setOutcome(i: number): void;
  /** Whether the chain confirms the market on the screen. */
  check: MarketCheck;
  /** Shares held in the selected outcome (base units); null while unknown or disconnected. */
  held: bigint | null;
  /** The next trading day's markets, once they are open; only read after the end of trading. */
  next: { date: string; href: string } | null;
  /** Bumped on each price update and after a fill: the quote is fetched again. */
  refresh: number;
  notice: string;
  onReview(r: Review): void;
}) {
  const { cfg, wallet, onRightChain, contracts, contractsError, geo } = useLive();
  const [side, setSide] = useState<Side>("buy");
  const [raw, setRaw] = useState("100");
  const [slipRaw, setSlipRaw] = useState(() => String(readSlippage(storage())));
  const slippageBps = slippageFromInput(slipRaw);
  const shares = parseWholeShares(raw);
  const account = wallet.status === "connected" ? wallet.account : null;

  const key = `${view.address}|${side}|${outcome}|${shares ?? ""}|${account ?? ""}`;
  const [quote, setQuote] = useState<{ key: string; q: Quote } | null>(null);
  const [failure, setFailure] = useState<{ key: string; e: unknown } | null>(null);
  // The API's block time from the last quote answer: block time only moves forward, so it holds for any market.
  const [apiTs, setApiTs] = useState<number | null>(null);
  const clock = ticketClock(blockTs, apiTs);
  const ended = tradingEnded(view, clock);
  const trading = view.state === "TRADING" && !ended;

  // Debounced; a newer input or price update aborts the request in flight.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `refresh` re-fetches on each price update
  useEffect(() => {
    if (shares === null || !trading) return;
    const ctrl = new AbortController();
    const client = createApiClient(cfg.apiUrl, { signal: ctrl.signal });
    const timer = setTimeout(() => {
      client.quote(view.address, quoteRequest({ outcome, shares, side, account })).then(
        (r) => {
          if (ctrl.signal.aborted) return;
          setQuote({ key, q: r.data });
          setFailure(null);
          setApiTs((prev) => laterTs(prev, apiBlockTs({ quote: r.data })));
        },
        (e: unknown) => {
          if (ctrl.signal.aborted) return;
          setFailure({ key, e });
          setApiTs((prev) => laterTs(prev, apiBlockTs({ error: e })));
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [view.address, outcome, shares, side, account, key, refresh, trading, cfg.apiUrl]);

  const q = quote?.key === key ? quote.q : null;
  const quoteError = failure?.key === key ? failure.e : null;
  const reason = ticketReason({
    side,
    walletReady: wallet.status === "connected" && onRightChain,
    market: check,
    contracts: contracts ? "ready" : contractsError ? "error" : "loading",
    geoBuy: geoBlockedText(geo, "buy"),
    state: view.state,
    blockTs: clock,
    haltTs: view.haltTs,
    shares,
    quoteError,
    held,
  });

  const gross = q ? BigInt(q.gross) : 0n;
  const fee = q ? BigInt(q.fee) : 0n;
  const total = q ? BigInt(q.total) : 0n;
  const nowWad = view.pricesWad[outcome] ?? 0n;
  const buying = side === "buy";
  const after = q ? priceAfter(q) : null;

  function commitSlippage() {
    setSlipRaw(String(slippageBps));
    saveSlippage(storage(), slippageBps);
  }

  const stamp = cfg.chainId === 31337 ? "Test tokens" : "Live";
  if (ended && clock !== null)
    return (
      <EndedTicket
        view={view}
        blockTs={clock}
        outcome={outcome}
        held={held}
        next={next}
        stamp={stamp}
      />
    );

  return (
    <aside id="live-order" className="ticket" tabIndex={-1} aria-label="Order ticket">
      <Heading stamp={stamp} />
      <div className="side-switch">
        {(["buy", "sell"] as const).map((x) => (
          <button type="button" key={x} aria-pressed={side === x} onClick={() => setSide(x)}>
            {x === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>
      <p className="ticket-label">Outcome</p>
      <div className={`outcome-picks ${view.labels.length > 2 ? "many" : ""}`}>
        {/* Display order (Yes before No, ranges ascending); each button chooses its on-chain outcome index. */}
        {outcomeButtons(view, outcome, setOutcome).map((b) => (
          <button type="button" key={b.key} aria-pressed={b.pressed} onClick={b.choose}>
            <span>{b.label}</span>
            <b>{wadToCents(b.priceWad)}</b>
          </button>
        ))}
      </div>
      <label className="ticket-label" htmlFor="live-share-qty">
        {buying ? "Shares to buy" : "Shares to sell"}
      </label>
      <div className="qty-input">
        <input
          id="live-share-qty"
          inputMode="numeric"
          type="number"
          min="1"
          max="1000000"
          step="1"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          aria-describedby={reason && reason !== NETWORK ? "live-ticket-error" : undefined}
        />
        <span>shares</span>
      </div>
      <div className="quick-qty">
        {QUICK.map((v) => (
          <button
            type="button"
            key={v}
            aria-pressed={raw === String(v)}
            onClick={() => setRaw(String(v))}
          >
            {v}
          </button>
        ))}
      </div>
      <label className="ticket-label" htmlFor="live-slippage">
        Price limit (slippage)
      </label>
      <div className="qty-input">
        <input
          id="live-slippage"
          inputMode="numeric"
          type="number"
          min={SLIPPAGE_MIN_BPS}
          max={SLIPPAGE_MAX_BPS}
          step="1"
          value={slipRaw}
          onChange={(e) => {
            setSlipRaw(e.target.value);
            saveSlippage(storage(), slippageFromInput(e.target.value));
          }}
          onBlur={commitSlippage}
        />
        <span>bps</span>
      </div>
      {after !== null && (
        <ExecutionPreview before={wadToFraction(nowWad)} q={{ priceAfter: wadToFraction(after) }} />
      )}
      <dl className="quote-lines">
        <Line label="Average / share" value={q ? wadToCents(BigInt(q.avgPriceWad)) : "—"} />
        <Line
          label={buying ? "Gross cost" : "Gross proceeds"}
          value={q ? formatUsdg(gross) : "—"}
        />
        <Line
          label={`Fee${q ? ` · ${feeShare(fee, gross)}` : ""}`}
          value={q ? formatUsdg(fee) : "—"}
        />
        <Line label={buying ? "Total cost" : "Net proceeds"} value={q ? formatUsdg(total) : "—"} />
        {buying && (
          <Line label="Payout if correct" value={shares !== null ? formatUsdg(shares) : "—"} />
        )}
      </dl>
      {q?.rampActive && (
        <p className="live-desk-note">
          The fee rises until trading ends at {etWithLocal(view.haltTs)}.
        </p>
      )}
      <p className="live-desk-note">{q ? `Quote at block ${q.block}` : "Fetching a quote…"}</p>
      {/* The first reason replaces the call to action (spec §6). */}
      {reason === NETWORK ? (
        <NetworkGuard>{null}</NetworkGuard>
      ) : reason ? (
        <p id="live-ticket-error" className="ticket-error" role="status">
          {reason}
        </p>
      ) : (
        <button
          type="button"
          className="ticket-cta"
          disabled={!q || shares === null}
          onClick={() => {
            if (q && shares !== null) onReview({ side, outcome, shares, quote: q, slippageBps });
          }}
        >
          <span>{buying ? "Review buy" : "Review sell"}</span>
          <Icon name="arrow" />
        </button>
      )}
      <div className="ticket-balance">
        <span>{buying ? "Most you pay at this limit" : "Held in this outcome"}</span>
        <b>
          {buying
            ? q
              ? formatUsdg(maxTotalFor(total, slippageBps))
              : "—"
            : held !== null
              ? `${formatShares(held)} shares`
              : "—"}
        </b>
      </div>
      {notice && (
        <p className="trade-notice" role="status">
          {notice}
        </p>
      )}
    </aside>
  );
}
