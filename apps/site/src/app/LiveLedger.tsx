import type { ApiMarket, ApiTrade, Position } from "../live/api/types.ts";
import {
  bAsShares,
  markValue,
  positionLabel,
  rangeLookups,
  stateBadge,
  terminalPath,
  tradeCash,
} from "../live/desk.ts";
import {
  bpsToPct,
  etDateTime,
  etTime,
  formatShares,
  formatUsdg,
  price8ToUsd,
  shortAddress,
  wadToPct,
} from "../live/format.ts";
import { FORMAT_OF, type MarketView, outcomePicks, toMarketView } from "../live/markets.ts";
import { Icon } from "../shared.jsx";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";

export const TABS = ["Outcomes", "Positions", "Activity", "Market terms", "Settlement"] as const;
export type Tab = (typeof TABS)[number];

const KIND_TEXT: Readonly<Record<ApiMarket["kind"], string>> = {
  ABOVE: "Strike (closes above)",
  RANGE: "Range (close buckets)",
  UPDOWN: "Up/down (close against the open)",
};

function Terms({ m, view }: { m: ApiMarket; view: MarketView }) {
  const rows: [string, string][] = [
    ["Kind", KIND_TEXT[m.kind]],
    ["Liquidity parameter b", `${bAsShares(m.bWad)} shares`],
    ["Market budget", formatUsdg(BigInt(m.budget))],
    ["Base fee", bpsToPct(m.baseFeeBps)],
    ["Late fee ramp, max", bpsToPct(m.rampMaxBps)],
    ["Trading halts", etTime(m.haltTs)],
  ];
  const equivalents = m.shareEquivalents8.map((e) => price8ToUsd(BigInt(e)));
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
      <p>{m.rule}</p>
      <a href="/field/liquidity">How the pool funds this market ↗</a>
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
  const badge = stateBadge(view, blockTs);
  const heading =
    m.state === "TRADING" ? (badge === "Halted" ? "Halted, awaiting the bell" : "Trading") : badge;
  const rows: [string, string][] = [
    ["State", m.state.charAt(0) + m.state.slice(1).toLowerCase()],
    ["Bell", etDateTime(m.closeTs)],
    ["Settlement price", m.settlePrice8 ? price8ToUsd(BigInt(m.settlePrice8)) : "Pending"],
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
      <p>{m.rule}</p>
      <a href={`/settlements/${m.ticker.toLowerCase()}/${m.date}`}>Settlement record and proof ↗</a>
    </div>
  );
}

function Positions({
  positions,
  connected,
  day,
}: {
  positions: Position[] | null;
  connected: boolean;
  day: ApiMarket[];
}) {
  const { api } = useLive();
  // Range positions on other dates: read their markets once for the bucket labels.
  const lookups = rangeLookups(positions ?? [], day);
  const key = lookups.join(",");
  const others = useApi(async () => {
    const out = new Map<string, string[]>();
    await Promise.all(
      lookups.map(async (a) => {
        try {
          const m = (await api.market(a)).data;
          out.set(a.toLowerCase(), toMarketView(m, [m]).labels);
        } catch {
          // keep "Bucket N"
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
    return <p className="ledger-empty">Your positions will appear here after your first fill.</p>;
  }
  return (
    <div className="table-wrap">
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
            // Today's markets give full labels; others (earlier dates) are labelled from their kind.
            const label = m
              ? toMarketView(m, day).labels[p.outcome]
              : others.data?.get(p.market.toLowerCase())?.[p.outcome];
            const shares = BigInt(p.shares);
            return (
              <tr key={`${p.market}:${p.outcome}`}>
                <td>
                  <a href={terminalPath(p.ticker, { market: p.market })}>
                    {p.ticker} · {FORMAT_OF[p.kind]} · {p.date} ↗
                  </a>
                </td>
                <td>{label ?? positionLabel(p.kind, p.outcome)}</td>
                <td>{formatShares(shares)}</td>
                <td>
                  {p.markWad === null
                    ? "—"
                    : `${formatUsdg(markValue(shares, BigInt(p.markWad)))}${p.markIsEstimate ? " · estimate" : ""}`}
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
              <td>{t.isBuy ? "Buy" : "Sell"}</td>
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
            {name === "Positions" && connected && <sup>{count}</sup>}
          </button>
        ))}
      </div>
      {tab === "Outcomes" && (
        <div className="outcome-ledger">
          {outcomePicks(view).map((p, pos) => {
            const pct = wadToPct(p.priceWad);
            return (
              <button
                type="button"
                key={p.index}
                onClick={() => onChoose(p.index)}
                aria-pressed={outcome === p.index}
              >
                <span className="outcome-num">0{pos + 1}</span>
                <b>{p.label}</b>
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
      {tab === "Positions" && <Positions positions={positions} connected={connected} day={day} />}
      {tab === "Activity" && (
        <Activity trades={trades} loading={tradesLoading} labels={view.labels} />
      )}
      {tab === "Market terms" && <Terms m={market} view={view} />}
      {tab === "Settlement" && <Settlement m={market} view={view} blockTs={blockTs} />}
    </section>
  );
}
