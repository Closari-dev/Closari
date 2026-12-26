import { settlement } from "@closari/core";
import type { ApiMarket, ApiTrade, MarketRule, Position } from "../live/api/types.ts";
import { resultTs } from "../live/clock.ts";
import {
  bAsShares,
  liveMarket,
  markValue,
  positionLabel,
  positionMark,
  rangeLookups,
  SETTLING,
  settlementHeading,
  settlementPriceText,
  terminalPath,
  tradeCash,
} from "../live/desk.ts";
import {
  bpsToPct,
  etTime,
  etWithLocal,
  formatShares,
  formatUsdg,
  price8ToUsd,
  shortAddress,
  wadToPct,
} from "../live/format.ts";
import { FORMAT_OF, type MarketView, outcomeButtons, toMarketView } from "../live/markets.ts";
import { settlementPath } from "../live/records.ts";
import { Icon } from "../shared.jsx";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { StockToken } from "./RecordParts.tsx";

export const TABS = ["Outcomes", "Positions", "Activity", "Market terms", "Settlement"] as const;
export type Tab = (typeof TABS)[number];

const KIND_TEXT: Readonly<Record<ApiMarket["kind"], string>> = {
  ABOVE: "Strike (closes above)",
  RANGE: "Range (close buckets)",
};

/** The API's rule, sentence by sentence (settlement, outcome, halt, void), as text. */
function Rule({ rule }: { rule: MarketRule }) {
  return (
    <>
      {[rule.settlement, rule.outcome, rule.halt, rule.void].map((s) => (
        <p key={s}>{s}</p>
      ))}
    </>
  );
}

function Terms({ m, view }: { m: ApiMarket; view: MarketView }) {
  const rows: [string, string][] = [
    ["Kind", KIND_TEXT[m.kind]],
    ["Liquidity parameter b", `${bAsShares(m.bWad)} shares`],
    ["Market budget", formatUsdg(BigInt(m.budget))],
    ["Base fee", bpsToPct(m.baseFeeBps)],
    ["Extra fee, last 30 minutes, up to", bpsToPct(m.rampMaxBps)],
    ["Trading ends", etWithLocal(m.haltTs)],
    [
      "Tie band",
      m.tieBand ? `±${bpsToPct(m.tieBand.bps)} of the settlement price` : "Not recorded yet",
    ],
  ];
  const equivalents = m.edgesShareEquivalent8.map((e) => price8ToUsd(BigInt(e)));
  return (
    <div className="market-terms">
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p>
        Token edges {view.edges8.map(price8ToUsd).join(" · ")}.
        {equivalents.length > 0 &&
          ` Equivalent share prices ${equivalents.join(" · ")} (display only).`}
      </p>
      <p>
        <StockToken s={m} />. {settlement.TOKEN_PRICE}
      </p>
      {m.tieBand && (
        <p>
          Void zones, token terms:{" "}
          {m.tieBand.zones8
            .map(([lo, hi]) => `${price8ToUsd(BigInt(lo))} – ${price8ToUsd(BigInt(hi))}`)
            .join(" · ")}
          . A settlement price inside a zone voids the market.
        </p>
      )}
      <Rule rule={m.rule} />
      <a href="/pool">The pool that funds this market ↗</a>
    </div>
  );
}

function Settlement({
  m,
  view,
  blockTs,
}: {
  m: ApiMarket;
  view: MarketView;
  blockTs: number | null;
}) {
  const heading = settlementHeading(view, blockTs);
  const rows: [string, string][] = [
    ["State", m.state.charAt(0) + m.state.slice(1).toLowerCase()],
    ["Close", etWithLocal(m.closeTs)],
    ["Result, at the earliest", etWithLocal(resultTs(m))],
    ["Settlement price", settlementPriceText(m)],
  ];
  return (
    <div className="proof-panel">
      <div className="proof-heading">
        <span className="status-lamp" />
        {heading} <small>{m.date}</small>
      </div>
      <dl>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <Rule rule={m.rule} />
      <a href={settlementPath(m.ticker, m.date)}>Settlement record and proof ↗</a>
    </div>
  );
}

function Positions({
  positions,
  settling,
  connected,
  day,
  current,
}: {
  positions: Position[] | null;
  settling: boolean;
  connected: boolean;
  day: ApiMarket[];
  /** The desk's market with its live prices. */
  current: ApiMarket;
}) {
  const { api } = useLive();
  // Range positions on other dates: read their markets once for the bucket labels.
  const lookups = rangeLookups(positions ?? [], day);
  const key = lookups.join(",");
  const others = useApi(async () => {
    const out = new Map<string, { labels: string[]; market: ApiMarket }>();
    await Promise.all(
      lookups.map(async (a) => {
        try {
          const d = (await api.market(a)).data;
          const m = liveMarket(d, d, {});
          out.set(a.toLowerCase(), { labels: toMarketView(m, [m]).labels, market: m });
        } catch {
          // keep "Bucket N" and no mark
        }
      }),
    );
    return out;
  }, [api, key]);
  if (!connected) {
    return <p className="ledger-empty">Connect a wallet to see your positions.</p>;
  }
  if (positions === null) return <p className="ledger-empty">Loading…</p>;
  const held = positions.filter((p) => BigInt(p.shares) > 0n);
  if (!held.length) {
    if (settling) return <p className="ledger-empty">{SETTLING}</p>;
    return <p className="ledger-empty">Your positions will appear here after your first fill.</p>;
  }
  return (
    <div className="table-wrap">
      {settling && <p className="live-note">{SETTLING}</p>}
      <table>
        <thead>
          <tr>
            <th>Market</th>
            <th>Outcome</th>
            <th>Shares</th>
            <th>Current mark</th>
          </tr>
        </thead>
        <tbody>
          {held.map((p) => {
            const m = day.find((x) => x.address.toLowerCase() === p.market.toLowerCase());
            const other = others.data?.get(p.market.toLowerCase());
            // Today's markets give full labels; others (earlier dates) are labelled from their kind.
            const label = m ? toMarketView(m, day).labels[p.outcome] : other?.labels[p.outcome];
            const shares = BigInt(p.shares);
            const isCurrent = p.market.toLowerCase() === current.address.toLowerCase();
            const markSrc = isCurrent ? current : (m ?? other?.market);
            const mark = markSrc ? positionMark(markSrc, p.outcome) : null;
            const ticker = p.ticker ?? m?.ticker ?? other?.market.ticker ?? null;
            return (
              <tr key={`${p.market}:${p.outcome}`}>
                <td>
                  {ticker ? (
                    <a href={terminalPath(ticker, { market: p.market })}>
                      {ticker} · {FORMAT_OF[p.kind]} · {p.date} ↗
                    </a>
                  ) : (
                    `${FORMAT_OF[p.kind]} · ${p.date}`
                  )}
                </td>
                <td>{label ?? positionLabel(p.kind, p.outcome)}</td>
                <td>{formatShares(shares)}</td>
                <td>
                  {mark === null
                    ? "—"
                    : `${formatUsdg(markValue(shares, mark.wad))}${mark.estimate ? " · estimate" : ""}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Activity({
  trades,
  loading,
  labels,
}: {
  trades: ApiTrade[];
  loading: boolean;
  labels: string[];
}) {
  if (!trades.length) {
    return <p className="ledger-empty">{loading ? "Loading…" : "No fills in this market yet."}</p>;
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Fill</th>
            <th>Outcome</th>
            <th>Shares</th>
            <th>Cash movement</th>
            <th>Time</th>
            <th>Account</th>
          </tr>
        </thead>
        <tbody>
          {trades.map((t) => (
            <tr key={`${t.tx}:${t.logIndex}`}>
              <td>{t.side === "BUY" ? "Buy" : "Sell"}</td>
              <td>{labels[t.outcome] ?? `Outcome ${t.outcome + 1}`}</td>
              <td>{formatShares(BigInt(t.shares))}</td>
              <td>{tradeCash(t)}</td>
              <td>{etTime(t.ts)}</td>
              <td className="live-mono">{shortAddress(t.owner)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function LiveLedger({
  tab,
  setTab,
  market,
  view,
  outcome,
  onChoose,
  positions,
  settling,
  connected,
  trades,
  tradesLoading,
  day,
  blockTs,
}: {
  tab: Tab;
  setTab(t: Tab): void;
  market: ApiMarket;
  view: MarketView;
  outcome: number;
  onChoose(i: number): void;
  positions: Position[] | null;
  /** The positions may miss the user's last transaction. */
  settling: boolean;
  connected: boolean;
  trades: ApiTrade[];
  tradesLoading: boolean;
  day: ApiMarket[];
  blockTs: number | null;
}) {
  const count = positions ? positions.filter((p) => BigInt(p.shares) > 0n).length : 0;
  return (
    <section className="ledger">
      <div className="ledger-tabs" role="toolbar" aria-label="Market records">
        {TABS.map((name) => (
          <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
            {name}
            {name === "Positions" && connected && <sup>{settling ? "…" : count}</sup>}
          </button>
        ))}
      </div>
      {tab === "Outcomes" && (
        <div className="outcome-ledger">
          {outcomeButtons(view, outcome, onChoose).map((b, pos) => {
            const pct = wadToPct(b.priceWad);
            return (
              <button type="button" key={b.key} onClick={b.choose} aria-pressed={b.pressed}>
                <span className="outcome-num">0{pos + 1}</span>
                <b>{b.label}</b>
                <i>
                  <em style={{ width: pct.replace("−", "") }} />
                </i>
                <strong>{pct}</strong>
                <Icon name="arrow" size={15} />
              </button>
            );
          })}
        </div>
      )}
      {tab === "Positions" && (
        <Positions
          positions={positions}
          settling={settling}
          connected={connected}
          day={day}
          current={market}
        />
      )}
      {tab === "Activity" && (
        <Activity trades={trades} loading={tradesLoading} labels={view.labels} />
      )}
      {tab === "Market terms" && <Terms m={market} view={view} />}
      {tab === "Settlement" && <Settlement m={market} view={view} blockTs={blockTs} />}
    </section>
  );
}
