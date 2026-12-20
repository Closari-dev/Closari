import { errorText } from "../live/api/client.ts";
import type { Stats as StatsData } from "../live/api/types.ts";
import { bpsToPct, formatUsdg } from "../live/format.ts";
import {
  PRE_LAUNCH,
  safetyRows,
  THRESHOLD_NAME,
  thresholdFigure,
  thresholdResult,
  withSevenDayAverage,
} from "../live/records.ts";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, Figures, Page, Panel } from "./PageParts.tsx";

const REFRESH_MS = 60_000;

function Thresholds({ s }: { s: StatsData }) {
  if (s.thresholds.length === 0) return <Empty>No thresholds reported.</Empty>;
  return (
    <div className="table-wrap">
      <table className="live-table">
        <thead>
          <tr>
            <th>Measure</th>
            <th>Target</th>
            <th>Date</th>
            <th>Value</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {s.thresholds.map((t) => (
            <tr key={t.name} data-result={t.result}>
              <td>{THRESHOLD_NAME[t.name] ?? t.name}</td>
              <td>{thresholdFigure(t.name, t.target)}</td>
              <td>{t.date ?? "Not set"}</td>
              <td>{thresholdFigure(t.name, t.value)}</td>
              <td>{thresholdResult(t)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Days({ s }: { s: StatsData }) {
  if (s.days.length === 0) return <Empty>No trading days counted yet.</Empty>;
  const rows = withSevenDayAverage(s.days).reverse();
  return (
    <div className="table-wrap">
      <table className="live-table">
        <thead>
          <tr>
            <th>Trading day</th>
            <th>Unique trading wallets</th>
            <th>Volume</th>
            <th>Active markets</th>
            <th>Active markets, 7-day average</th>
            <th>Day-void rate</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((d) => (
            <tr key={d.date}>
              <td>{d.date}</td>
              <td>{d.uniqueWallets.toLocaleString("en-US")}</td>
              <td>{formatUsdg(BigInt(d.volume), 0)}</td>
              <td>{d.activeMarkets.toLocaleString("en-US")}</td>
              <td>{d.avg7.toFixed(1)}</td>
              <td>{d.dayVoidBps === null ? "—" : bpsToPct(d.dayVoidBps)}</td>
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
            data.launchDate && <p className="live-note">Counted from {data.launchDate}.</p>
          )}
          <Panel title="Thresholds">
            <Thresholds s={data} />
          </Panel>
          <Panel title="Safety stops">
            <Figures rows={safetyRows(data.safety)} />
          </Panel>
          <Panel title="By trading day">
            <Days s={data} />
          </Panel>
        </div>
      ) : error ? null : (
        <Panel title="Thresholds">
          <Empty>Loading…</Empty>
        </Panel>
      )}
    </Page>
  );
}
