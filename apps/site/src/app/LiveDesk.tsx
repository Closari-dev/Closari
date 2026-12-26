import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Address } from "viem";
import { InstrumentIcon } from "../InstrumentIcon.jsx";
import { IP_GEOLOCATION } from "../links.js";
import type { ApiMarket, ApiMarketDetail, ApiTrade } from "../live/api/types.ts";
import { compareShown, type MarketCheck } from "../live/chain/settings.ts";
import { networkLabel } from "../live/chains.ts";
import { clockLine, tradingEnded } from "../live/clock.ts";
import {
  chartEnd,
  defaultOutcome,
  FORMATS,
  historyQuery,
  laterDay,
  liveMarket,
  loadDay,
  type MarketPatch,
  mergeTrades,
  type Period,
  paperPath,
  parseSelection,
  railTickers,
  referenceMarket,
  referencePrice,
  type Selection,
  stateBadge,
  terminalPath,
  tradeFromMessage,
  wadToFraction,
  withLive,
} from "../live/desk.ts";
import { price8ToUsd, wadToCents } from "../live/format.ts";
import {
  type Format,
  LEVELS,
  LINK_LEVELS,
  levelOf,
  levelText,
  outcomePicks,
  pickMarket,
  shownOf,
  toMarketView,
} from "../live/markets.ts";
import { settlementPath } from "../live/records.ts";
import { MarketClock } from "../MarketInstruments.jsx";
import { allAssets, pctOffset } from "../markets.js";
import { Icon } from "../shared.jsx";
import { useLive } from "./context.ts";
import GeoBanner from "./GeoBanner.tsx";
import {
  useAccountRead,
  useApi,
  useBlockTime,
  useChainShares,
  usePriceHistory,
  useStreamChannel,
} from "./hooks.ts";
import LiveChart from "./LiveChart.tsx";
import LiveLedger, { type Tab } from "./LiveLedger.tsx";
import LiveTicket, { type Draft } from "./LiveTicket.tsx";
import ReviewDialog, { type ReviewItem } from "./ReviewDialog.tsx";
import { TestMoney } from "./TestNetwork.tsx";
import "../terminal.css";

const POLL_MS = 10_000;
/** Holdings, when nothing happens here: a trade from another page or device. */
const ACCOUNT_MS = 30_000;
/** How often a day whose trading has ended looks for the next day's markets. */
const LATER_MS = 60_000;
const NEUTRAL = "#8b8b93";

// markets.js is untyped JS: its rows are read through this shape.
type Asset = {
  ticker: string;
  issuer: string;
  sector: string;
  color: string;
  art: string;
  logo: string;
};
const ASSETS = allAssets as unknown as readonly Asset[];
const assetOf = (ticker: string): Asset | null => ASSETS.find((a) => a.ticker === ticker) ?? null;
const KNOWN = ASSETS.map((a) => a.ticker);

/** A market pinned with `?market=` that is not in today's list: shown read only. */
function Pinned({ address }: { address: Address }) {
  const { api, reorgEpoch } = useLive();
  const blockTs = useBlockTime();
  const m = useApi(async () => (await api.market(address)).data, [api, address, reorgEpoch]);
  if (!m.data) {
    return (
      <section className="analysis-panel live-desk-missing">
        <p className="ledger-empty">{m.error ? "This market could not be read." : "Loading…"}</p>
      </section>
    );
  }
  const md = liveMarket(m.data, m.data, {});
  const v = toMarketView(md, [md]);
  const badge = stateBadge(v, blockTs);
  return (
    <section className="analysis-panel live-desk-missing">
      <p className="eyebrow">
        {v.ticker} · {v.format} · {v.date}
        {badge && <span className="live-desk-badge">{badge}</span>}
      </p>
      <h1>{v.question}</h1>
      <p>This market is not listed for trading today. Shown read only.</p>
      <ul>
        {outcomePicks(v).map((p) => (
          <li key={p.index}>
            {p.label} {wadToCents(p.priceWad)}
          </li>
        ))}
      </ul>
      <p>
        <a href={settlementPath(v.ticker, v.date)}>Settlement record and proof ↗</a>
      </p>
    </section>
  );
}

function Rail({
  day,
  sel,
  current,
  blockTs,
}: {
  day: ApiMarket[];
  sel: Selection;
  current: string;
  blockTs: number | null;
}) {
  const tickers = railTickers(day, KNOWN);
  const waiting = day.some((m) => m.state === "TRADING");
  const trading = day.some((m) => m.state === "TRADING" && !tradingEnded(m, blockTs));
  const date = day[0]?.date;
  return (
    <section className="ticker-rack" aria-label="Market selector">
      <div className="rack-top">
        <p className="eyebrow">
          Live markets{date ? ` · ${date}` : ""}
          {date && !trading ? (waiting ? " · trading ended" : " · not trading") : ""}
        </p>
      </div>
      <div className="ticker-list">
        {tickers.map((t) => {
          const a = assetOf(t);
          const m = pickMarket(day, { ticker: t, format: sel.format, level: null, address: null });
          const p = m ? referencePrice(m) : null;
          const small =
            m === null
              ? "—"
              : m.state !== "TRADING"
                ? m.state === "RESOLVED"
                  ? "Resolved"
                  : "Voided"
                : p === null
                  ? "—"
                  : wadToCents(p);
          return (
            <a
              className={`ticker-chip ${t === current ? "selected" : ""}`}
              href={terminalPath(t, { format: sel.format, level: sel.level, date: sel.date })}
              key={t}
              aria-current={t === current ? "true" : undefined}
            >
              {a ? <img className="stock-logo" alt={a.issuer} src={a.logo} /> : null}
              <span>
                <b>{t}</b>
                <small>{small}</small>
              </span>
            </a>
          );
        })}
        {!tickers.length && <p className="rack-empty">No markets are listed yet.</p>}
      </div>
    </section>
  );
}

function Footer({ ticker, block }: { ticker: string; block: number | null }) {
  const { cfg } = useLive();
  return (
    <div className="desk-footer">
      <span>
        {networkLabel(cfg)} · Prices from the Closari API
        {block !== null ? ` at block ${block}` : ""} ·{" "}
        <a href={IP_GEOLOCATION.href} target="_blank" rel="noopener noreferrer">
          {IP_GEOLOCATION.label}
        </a>
      </span>
      <a href={paperPath(ticker)}>Paper terminal ↗</a>
    </div>
  );
}

function Missing({ day, sel }: { day: ApiMarket[]; sel: Selection }) {
  const formats = FORMATS.filter((f) => referenceMarket(day, sel.ticker, f) !== null);
  const levels = LINK_LEVELS.filter((lv) =>
    day.some((m) => m.ticker === sel.ticker && m.kind === "ABOVE" && levelOf(m, day) === lv),
  );
  const others = railTickers(day, KNOWN).filter((t) => t !== sel.ticker);
  return (
    <section className="analysis-panel live-desk-missing">
      <h1>No live market for this selection today</h1>
      {formats.length > 0 ? (
        <>
          <p>Available for {sel.ticker}:</p>
          <ul>
            {formats.map((f) => (
              <li key={f}>
                <a href={terminalPath(sel.ticker, { format: f, date: sel.date })}>{f} ↗</a>
              </li>
            ))}
            {sel.format === "Strike" &&
              levels.map((lv) => (
                <li key={lv}>
                  <a
                    href={terminalPath(sel.ticker, {
                      format: "Strike",
                      level: lv,
                      date: sel.date,
                    })}
                  >
                    Strike {levelText(lv)} ↗
                  </a>
                </li>
              ))}
          </ul>
        </>
      ) : (
        others.length > 0 && (
          <>
            <p>Listed today:</p>
            <ul>
              {others.map((t) => (
                <li key={t}>
                  <a href={terminalPath(t, { date: sel.date })}>{t} ↗</a>
                </li>
              ))}
            </ul>
          </>
        )
      )}
    </section>
  );
}

export default function LiveDesk({ route }: { route: string }) {
  const { api, reorgEpoch } = useLive();
  const sel = useMemo(() => parseSelection(route), [route]);
  // A refetch (reorg) keeps the last list on screen instead of dropping to "Loading…".
  const lastDay = useRef<ApiMarket[] | null>(null);
  const markets = useApi(
    () => loadDay(api, lastDay.current?.[0]?.date ?? null, sel.date),
    [api, reorgEpoch, sel.date],
  );
  if (markets.data) lastDay.current = markets.data;
  const dayData = markets.data ?? lastDay.current;
  const chainTs = useBlockTime();

  // The review lives above the desk's remount key, so a reorg or list refetch mid-flow keeps an
  // open review, its refusal and its signed order.
  const [review, setReview] = useState<ReviewItem | null>(null);
  const [notice, setNotice] = useState<{ address: string; text: string } | null>(null);
  const kept = useRef<Kept | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [staleTick, setStaleTick] = useState(0);
  const reviewAddress = review?.view.address ?? null;
  const onFilled = useCallback(
    (text: string) => {
      setReview(null);
      if (reviewAddress) setNotice({ address: reviewAddress, text });
      setReloadTick((n) => n + 1);
    },
    [reviewAddress],
  );
  const onRefresh = useCallback(() => setReloadTick((n) => n + 1), []);
  const onStale = useCallback(() => setStaleTick((n) => n + 1), []);
  const onReview = useCallback((item: ReviewItem) => {
    setNotice(null);
    setReview(item);
  }, []);
  const dialog = (
    <ReviewDialog
      item={review}
      blockTs={chainTs}
      onClose={() => setReview(null)}
      onFilled={onFilled}
      onRefresh={onRefresh}
      onStale={onStale}
    />
  );

  const day = dayData ?? [];
  const date = day[0]?.date ?? null;
  const reloadMarkets = markets.reload;
  useStreamChannel(date ? `markets:${date}` : null, () => reloadMarkets());
  const picked = useMemo(() => pickMarket(day, sel), [day, sel]);
  const ticker = picked?.ticker ?? sel.ticker;
  const asset = assetOf(ticker);
  const style = { "--asset": asset?.color ?? NEUTRAL } as CSSProperties;

  if (!dayData) {
    return (
      <main className="terminal live-loading" style={style}>
        <GeoBanner />
        {markets.error ? (
          <section className="analysis-panel live-desk-missing" role="alert">
            <h1>The Closari API could not be reached.</h1>
            <p>
              Live markets need the API. The paper terminal works without it.{" "}
              <a href={paperPath(ticker)}>Paper terminal ↗</a>
            </p>
          </section>
        ) : (
          <p className="ledger-empty">Loading…</p>
        )}
        {dialog}
      </main>
    );
  }

  return (
    <main className="terminal" style={style}>
      <GeoBanner />
      <TestMoney />
      <Rail day={day} sel={sel} current={ticker} blockTs={chainTs} />
      {picked ? (
        <Desk
          key={`${picked.address}:${reorgEpoch}`}
          base={picked}
          day={day}
          sel={sel}
          chainTs={chainTs}
          notice={notice?.address === picked.address ? notice.text : ""}
          reloadTick={reloadTick}
          staleTick={staleTick}
          onReview={onReview}
          kept={kept}
        />
      ) : (
        <>
          <div className="workspace-grid">
            <div className="market-column">
              {sel.address ? <Pinned address={sel.address} /> : <Missing day={day} sel={sel} />}
            </div>
          </div>
          <Footer ticker={ticker} block={null} />
        </>
      )}
      {dialog}
    </main>
  );
}

/** A visitor's choices in one market. */
type Kept = {
  address: string;
  /** The outcome that the link named when they were made. */
  linked: number | null;
  outcome: number;
  tab: Tab;
  draft: Draft | null;
};

function Desk({
  base,
  day,
  sel,
  chainTs,
  notice,
  reloadTick,
  staleTick,
  onReview,
  kept,
}: {
  base: ApiMarket;
  day: ApiMarket[];
  sel: Selection;
  chainTs: number | null;
  /** The ticket notice for this market (set after a fill). */
  notice: string;
  /** Bumped after a fill or when an order was used: reload account, market, trades and quote. */
  reloadTick: number;
  /** Bumped when the review asks for a new quote. */
  staleTick: number;
  onReview(item: ReviewItem): void;
  /** What the visitor chose and entered here before the desk started anew. */
  kept: { current: Kept | null };
}) {
  const { api, wallet, streamStatus, isMarket, settings } = useLive();
  const address = base.address;
  const detail = useApi<ApiMarketDetail>(
    async () => (await api.market(address)).data,
    [api, address],
  );
  const [patch, setPatch] = useState<MarketPatch>({});
  const [refresh, setRefresh] = useState(0);
  // A fresh read replaces what the stream patched; either way the quote follows the prices.
  useEffect(() => {
    if (detail.data) {
      setPatch({});
      setRefresh((n) => n + 1);
    }
  }, [detail.data]);

  const src: ApiMarket = useMemo(
    () => liveMarket(base, detail.data, patch),
    [base, detail.data, patch],
  );
  const view = useMemo(() => toMarketView(src, day), [src, day]);
  // Read when the market is opened, so that an order waits for nothing. Asked again until the chain answers; an answer
  // is kept, so later rounds send no request.
  const onChain = useApi(
    () => Promise.all([isMarket(address), settings(address)]),
    [isMarket, settings, address],
    { refreshMs: POLL_MS },
  );
  const check: MarketCheck = onChain.data
    ? onChain.data[0]
      ? compareShown(shownOf(view), onChain.data[1])
      : "differs"
    : onChain.error
      ? "unread"
      : "loading";
  // Chain time only (markets.get sends a block number, not its time).
  const blockTs = chainTs;
  const block = patch.block ?? detail.data?.live.block ?? null;

  const reloadDetail = detail.reload;
  // Prices arrive by message only while the socket is open; otherwise they are polled.
  const streamUp = streamStatus === "open";
  useEffect(() => {
    if (streamUp) return;
    const timer = setInterval(reloadDetail, POLL_MS);
    return () => clearInterval(timer);
  }, [streamUp, reloadDetail]);

  const [liveTrades, setLiveTrades] = useState<ApiTrade[]>([]);
  const trades = useApi(
    async () => (await api.trades(address, { limit: 50 })).data,
    [api, address],
  );
  const shownTrades = useMemo(
    () => mergeTrades(liveTrades, trades.data ?? []),
    [liveTrades, trades.data],
  );

  const [period, setPeriod] = useState<Period>("All");
  const history = usePriceHistory(base, period, blockTs);

  useStreamChannel(`prices:${address}`, (m) => {
    if (m.type !== "prices") return;
    setPatch((p) => ({ ...p, pricesWad: m.pricesWad, block: m.block }));
    setRefresh((n) => n + 1);
  });
  useStreamChannel(`trades:${address}`, (m) => {
    if (m.type !== "trade") return;
    setLiveTrades((l) => mergeTrades([tradeFromMessage(m)], l));
    history.onTrade(m);
  });
  // Market messages arrive on the date's channel; this desk keeps its own market's.
  useStreamChannel(`markets:${base.date}`, (m) => {
    if (m.type !== "market" || m.market.toLowerCase() !== address.toLowerCase()) return;
    setPatch((p) => ({ ...p, state: m.state, winner: m.winner, voidReason: m.voidReason }));
  });

  const account = wallet.status === "connected" ? wallet.account : null;
  const acct = useAccountRead((a, who) => a.account(who), ACCOUNT_MS);
  const onChainShares = useChainShares(address, base.outcomes, ACCOUNT_MS);

  // The same market and the same link: the visitor's own choices go on.
  const [before] = useState(() => {
    const k = kept.current;
    return k && k.address === address && k.linked === sel.outcome ? k : null;
  });
  const [selected, setSelected] = useState(() => {
    if (before) return before.outcome;
    const n = base.outcomes;
    return sel.outcome !== null && sel.outcome < n ? sel.outcome : defaultOutcome(base.kind, n);
  });
  // Follow the route's outcome when it changes for the same market.
  const nOutcomes = base.outcomes;
  const linked = useRef(sel.outcome);
  useEffect(() => {
    if (linked.current === sel.outcome) return;
    linked.current = sel.outcome;
    if (sel.outcome !== null && sel.outcome < nOutcomes) setSelected(sel.outcome);
  }, [sel.outcome, nOutcomes]);
  const outcome = Math.min(selected, view.labels.length - 1);
  const [tab, setTab] = useState<Tab>(before?.tab ?? "Outcomes");
  const [draft, setDraft] = useState<Draft | null>(before?.draft ?? null);
  useEffect(() => {
    kept.current = { address, linked: sel.outcome, outcome: selected, tab, draft };
  }, [kept, address, sel.outcome, selected, tab, draft]);

  const held = useMemo(() => {
    if (!account) return null;
    if (onChainShares.data) return onChainShares.data[outcome] ?? 0n;
    // Without an answer from the chain the API's word counts, unless it may be older than the last transaction.
    if (!acct.data || !acct.settled) return null;
    let sum = 0n;
    for (const p of acct.data.positions) {
      if (p.market.toLowerCase() === address.toLowerCase() && p.outcome === outcome) {
        sum += BigInt(p.shares);
      }
    }
    return sum;
  }, [account, onChainShares.data, acct.data, acct.settled, address, outcome]);

  const current = view.pricesWad[outcome];
  const historyPoints = history.points;
  const points = useMemo(() => {
    const raw = historyPoints(outcome);
    const end = chartEnd(blockTs, base.haltTs);
    const live = current !== undefined && end !== null;
    return withLive(raw, live ? { ts: end, value: wadToFraction(current) } : null);
  }, [historyPoints, outcome, current, blockTs, base.haltTs]);
  const win = historyQuery(period, blockTs, base);

  const reloadAcct = acct.reload;
  const reloadShares = onChainShares.reload;
  const reloadTrades = trades.reload;
  // Ticks from above: skip the value seen at mount (a remount must not reload twice).
  const seenReload = useRef(reloadTick);
  useEffect(() => {
    if (seenReload.current === reloadTick) return;
    seenReload.current = reloadTick;
    reloadAcct();
    reloadShares();
    reloadDetail();
    reloadTrades();
  }, [reloadTick, reloadAcct, reloadShares, reloadDetail, reloadTrades]);
  useEffect(() => {
    if (notice) setTab("Positions");
  }, [notice]);

  const asset = assetOf(view.ticker);
  const badge = stateBadge(view, blockTs);
  // The API sends no reference price: Strike shows its strike, Range its outer edges.
  const firstEdge = view.edges8[0];
  const lastEdge = view.edges8[view.edges8.length - 1];
  const formatLine: Record<Format, ReactNode> = {
    Strike: (
      <>
        Token strike <b>{price8ToUsd(view.strike8 ?? 0n)}</b>
        {view.level === 0 && <small>the price at listing, rounded</small>}
      </>
    ),
    Range:
      firstEdge !== undefined && lastEdge !== undefined ? (
        <>
          Ladder edges <b>{price8ToUsd(firstEdge)}</b> to <b>{price8ToUsd(lastEdge)}</b>
        </>
      ) : (
        "Ladder edges"
      ),
  };
  const label = view.labels[outcome] ?? "";
  // What the day has decides what there is to choose from: a stock with one market has no formats and no ladder.
  const formats = FORMATS.filter((f) => referenceMarket(day, view.ticker, f) !== null);
  const strikes = LEVELS.map((lv) => ({
    lv,
    m: day.find((x) => x.ticker === view.ticker && x.kind === "ABOVE" && levelOf(x, day) === lv),
  })).filter((x) => x.m !== undefined);
  const line = clockLine(view, blockTs);
  // Between the end of trading and the result, the next day's markets are one click away once they are listed.
  const ended = tradingEnded(view, blockTs);
  const later = useApi(
    async () => (ended ? await laterDay(api, base.date, blockTs) : null),
    [api, base.date, ended],
    { refreshMs: ended ? LATER_MS : undefined },
  );
  const next = later.data && {
    date: later.data.date,
    href: terminalPath(
      later.data.tickers.includes(view.ticker) ? view.ticker : (later.data.tickers[0] ?? ""),
      { format: view.format, date: later.data.date },
    ),
  };

  return (
    <>
      <div className="workspace-grid">
        <div className="market-column">
          <section className="analysis-panel">
            <div className="instrument-head">
              {asset && (
                <div className="instrument-art">
                  <img src={asset.art} alt="" />
                  <img className="instrument-logo stock-logo" src={asset.logo} alt={asset.issuer} />
                </div>
              )}
              <div>
                <p className="eyebrow">
                  {view.ticker} / {asset ? asset.sector : view.ticker}
                  {badge && <span className="live-desk-badge">{badge}</span>}
                </p>
                <h1>{view.question}</h1>
                {line && <p className="live-desk-clock">{line}</p>}
                {next && (
                  <a className="live-desk-next" href={next.href}>
                    Markets for {next.date} are open ↗
                  </a>
                )}
                <button
                  type="button"
                  className="jump-ticket"
                  onClick={() => {
                    const el = document.getElementById("live-order");
                    el?.focus({ preventScroll: true });
                    el?.scrollIntoView({ block: "start" });
                  }}
                >
                  Order ticket ↓
                </button>
              </div>
            </div>
            <div className="format-bar">
              {formats.length > 1 && (
                <div className="format-tabs">
                  {formats.map((f) => (
                    <a
                      key={f}
                      href={terminalPath(view.ticker, { format: f, date: sel.date })}
                      aria-current={view.format === f ? "page" : undefined}
                    >
                      {f}
                    </a>
                  ))}
                </div>
              )}
              <span>
                {formatLine[view.format]}
                {view.shareEquivalent8 !== null && (
                  <small>≈ {price8ToUsd(view.shareEquivalent8)} / share (display only)</small>
                )}
              </span>
            </div>
            {view.format === "Strike" && strikes.length > 1 && (
              <nav className="strike-board" aria-label="Daily strike markets">
                <div className="instrument-label">
                  <span>Strike ladder</span>
                </div>
                <div className="strike-keys">
                  {strikes.map(({ lv, m }) => {
                    if (!m) return null;
                    const edge = BigInt(m.edges8[0] ?? "0");
                    const eq = m.edgesShareEquivalent8[0];
                    // The Yes price is outcome 1 (a close above the strike).
                    const yes =
                      m.address === address ? view.pricesWad[1] : BigInt(m.lastPricesWad[1] ?? "0");
                    return (
                      <a
                        key={lv}
                        href={terminalPath(view.ticker, {
                          format: "Strike",
                          level: lv,
                          date: sel.date,
                        })}
                        aria-current={m.address === address ? "page" : undefined}
                        aria-label={`${pctOffset(lv)} strike, ${price8ToUsd(edge)} per token${eq ? `, approximately ${price8ToUsd(BigInt(eq))} per share` : ""}`}
                      >
                        <span className="strike-offset">{pctOffset(lv)}</span>
                        <strong>{price8ToUsd(edge)}</strong>
                        <small>{eq ? `≈ ${price8ToUsd(BigInt(eq))}/sh` : " "}</small>
                        <i aria-hidden="true">
                          <b style={{ width: `${wadToFraction(yes ?? 0n) * 100}%` }} />
                        </i>
                      </a>
                    );
                  })}
                </div>
              </nav>
            )}
            <LiveChart
              label={label}
              points={points}
              current={current !== undefined ? wadToFraction(current) : null}
              period={period}
              onPeriod={setPeriod}
              from={win.from}
              to={chartEnd(blockTs, view.haltTs)}
              status={history.status}
            />
          </section>
          <LiveLedger
            tab={tab}
            setTab={setTab}
            market={src}
            view={view}
            outcome={outcome}
            onChoose={setSelected}
            positions={account ? (acct.data?.positions ?? null) : null}
            connected={account !== null}
            settling={!acct.settled}
            trades={shownTrades}
            tradesLoading={trades.loading}
            day={day}
            blockTs={blockTs}
          />
        </div>
        <div className="order-column">
          <LiveTicket
            view={view}
            blockTs={blockTs}
            outcome={outcome}
            setOutcome={setSelected}
            check={check}
            held={held}
            next={next}
            refresh={refresh}
            renew={reloadTick + staleTick}
            notice={notice}
            draft={draft}
            onDraft={setDraft}
            onReview={(r) => onReview({ r, view })}
          />
          <section className="session-card">
            <div className="session-card-top">
              <p className="eyebrow">
                <InstrumentIcon name="clock" size={21} />
                Market clock
              </p>
              <span>ET</span>
            </div>
            <MarketClock market={view} now={blockTs} />
            <p className="settlement-caption">
              Closari settles on the Chainlink price at the bell, usually within 0.5% of the
              exchange’s closing price. A strike within 0.5% of the settlement price voids the
              market. The exchange’s closing print may differ.
            </p>
            <button
              type="button"
              className="proof-link"
              onClick={() => {
                setTab("Settlement");
                requestAnimationFrame(() =>
                  document.querySelector(".ledger")?.scrollIntoView({ block: "nearest" }),
                );
              }}
            >
              Settlement details <Icon name="diagonal" size={13} />
            </button>
          </section>
        </div>
      </div>
      <Footer ticker={view.ticker} block={block} />
    </>
  );
}
