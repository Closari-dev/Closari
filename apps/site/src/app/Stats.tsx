import { errorText } from "../live/api/client.ts";
import type { Stats as StatsData } from "../live/api/types.ts";
import {
  dayRows,
  PRE_LAUNCH,
  rateText,
  safetyRows,
  statUsdg,
  THRESHOLD_NAME,
  thresholdFigure,
  thresholdResult,
} from "../live/records.ts";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, Figures, Page, Panel } from "./PageParts.tsx";

const REFRESH_MS = 60_000;

export function Thresholds({ s }: { s: StatsData }) {
  if (s.thresholds.length === 0)
    return <Empty>{s.thresholdsNote ?? "No growth targets reported."}</Empty>;
  return (
    <div className="table-wrap">
      <table className="live-table">
        <thead>
          <tr>
            <th>Measure</th>
            <th>Target</th>
            <th>Date</th>
            <th>Value at the date</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {s.thresholds.map((t) => (
            <tr key={t.metric} data-result={t.status}>
              <td>{THRESHOLD_NAME[t.metric] ?? t.metric}</td>
              <td>{thresholdFigure(t.metric, t.threshold)}</td>
              <td>{t.date ?? "Not set"}</td>
              <td>{thresholdFigure(t.metric, t.valueAtDate)}</td>
              <td>{thresholdResult(t)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Totals({ s }: { s: StatsData }) {
  return (
    <Figures
      rows={[
        ["Unique trading wallets", s.value.uniqueWallets.toLocaleString("en-US")],
        ["Cumulative volume", statUsdg(BigInt(s.value.cumulativeVolume))],
        ["Active markets per day, 7-day average", s.value.activeMarkets7dAvg.toFixed(1)],
      ]}
    />
  );
}

function Days({ s }: { s: StatsData }) {
  const rows = dayRows(s).reverse();
  if (rows.length === 0) return <Empty>No trading days counted yet.</Empty>;
  return (
    <div className="table-wrap">
      <table className="live-table">
        <thead>
          <tr>
            <th>Trading day</th>
            <th>Active markets</th>
            <th>Active markets, 7-day average</th>
            <th>Day-void rate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.date}>
              <td>{d.date}</td>
              <td>{d.active.toLocaleString("en-US")}</td>
              <td>{d.avg7.toFixed(1)}</td>
              <td>{d.dayVoidRate === null ? "—" : rateText(d.dayVoidRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function Stats(_props: { route: string }) {
  const { api } = useLive();
  const { data, error } = useApi(async () => (await api.stats()).data, [api], {
    refreshMs: REFRESH_MS,
  });
  return (
    <Page
      title="Stats"
      intro="Launch measures and safety stops by trading day, as the Closari indexer counts them."
    >
      {error ? <p className="live-warn live-page-warn">{errorText(error)}</p> : null}
      {data ? (
        <div className="live-col">
          {data.phase === "pre-launch" ? (
            <div className="live-banner" role="note">
              <p className="live-flag">Notice · Pre-launch</p>
              <p>{PRE_LAUNCH}</p>
            </div>
          ) : (
            <p className="live-note">Counted from {data.from}.</p>
          )}
          <Panel title="Growth targets">
            <Thresholds s={data} />
          </Panel>
          <Panel title="So far">
            <Totals s={data} />
          </Panel>
          <Panel title="Safety stops">
            <Figures rows={safetyRows(data.safety)} />
          </Panel>
          <Panel title="By trading day">
            <Days s={data} />
          </Panel>
        </div>
      ) : error ? null : (
        <Panel title="Growth targets">
          <Empty>Loading…</Empty>
        </Panel>
      )}
    </Page>
  );
}
