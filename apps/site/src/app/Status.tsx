import { OFFICIAL_X } from "../links.js";
import { errorText } from "../live/api/client.ts";
import type { AlertRow, Status as StatusData } from "../live/api/types.ts";
import { etDateTime } from "../live/format.ts";
import {
  blockText,
  ethText,
  GEOFENCE_TEXT,
  lagText,
  relayStateText,
  sortAlerts,
  USDG_MODE_TEXT,
} from "../live/records.ts";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, type Figure, Figures, Page, Panel } from "./PageParts.tsx";
import { SettlementTable, Severity } from "./RecordParts.tsx";

const REFRESH_MS = 15_000;

const when = (ts: number | null): string => (ts === null ? "Not yet" : etDateTime(ts));

/** Links at the foot of the status page, shown even when the API cannot be reached. An external
 *  link opens in a new tab with no opener and no referrer. */
type LinkGroup = {
  title: string;
  links: readonly { href: string; label: string; external?: boolean }[];
};
const LINK_GROUPS: readonly LinkGroup[] = [
  {
    title: "Records",
    links: [
      { href: "/settlements", label: "Settlements and proof checks" },
      { href: "/stats", label: "Stats and safety stops" },
    ],
  },
  {
    title: "If the service stops",
    links: [
      { href: "/if-closari-stops", label: "What happens if the Closari service stops" },
      { href: "/recovery", label: "Keep access to your funds" },
    ],
  },
  {
    title: "Follow",
    links: [{ href: OFFICIAL_X.href, label: OFFICIAL_X.label, external: true }],
  },
];

function indexerRows(s: StatusData): Figure[] {
  const i = s.indexer;
  return [
    ["Indexed block (cursor)", blockText(i.cursor)],
    ["Head, primary RPC", blockText(i.heads.primary)],
    [
      "Head, second RPC",
      i.heads.secondary === null ? "Not configured" : i.heads.secondary.toLocaleString("en-US"),
    ],
    ["Lag", lagText(i.lagBlocks, i.lagSeconds)],
    ["Last reconcile", when(i.lastReconcile)],
    ["Last monitor run", when(i.lastMonitor)],
    ["Schema version", String(i.schemaVersion)],
  ];
}

function serviceRows(s: StatusData): Figure[] {
  const r = s.relay;
  return [
    ["USDG authorization mode", USDG_MODE_TEXT[s.usdg.mode] ?? s.usdg.mode],
    ["Last USDG probe", s.usdg.probe === "failed" ? `${when(s.usdg.at)}, failed` : when(s.usdg.at)],
    ["Relay", relayStateText(r)],
    ["Relayed trades today", `${r.today.trades} of ${r.caps.trades}`],
    ["Relay network fees today", `${ethText(r.today.feeWei)} of ${ethText(r.caps.gasWei)}`],
    ["Relayed trades per account per day", String(r.caps.perAccount)],
    ["Gas limit per relayed trade", BigInt(r.caps.maxGasPerTrade).toLocaleString("en-US")],
    ["Region check", GEOFENCE_TEXT[s.geofence.mode] ?? s.geofence.mode],
    ["Indexer build", s.builds.indexer ?? "Not reported"],
    ["API build", s.builds.api ?? "Not reported"],
  ];
}

function AlertTable({ rows, resolved }: { rows: AlertRow[]; resolved: boolean }) {
  return (
    <div className="table-wrap">
      <table className="live-table">
        <caption>{resolved ? "Resolved in the last 7 days" : "Open"}</caption>
        <thead>
          <tr>
            <th>Severity</th>
            <th>Code</th>
            <th>Since</th>
            <th>Last seen</th>
            <th>Count</th>
            {resolved && <th>Resolved</th>}
          </tr>
        </thead>
        <tbody>
          {sortAlerts(rows).map((a) => (
            <tr key={a.key}>
              <td>
                <Severity level={a.severity} />
              </td>
              <td>{a.code}</td>
              <td>{etDateTime(a.since)}</td>
              <td>{etDateTime(a.lastSeen)}</td>
              <td>{a.count.toLocaleString("en-US")}</td>
              {resolved && <td>{when(a.resolvedAt)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Alerts({ s }: { s: StatusData }) {
  return (
    <Panel title="Alerts">
      {s.alerts.open.length === 0 ? (
        <Empty>No open alerts.</Empty>
      ) : (
        <AlertTable rows={s.alerts.open} resolved={false} />
      )}
      {s.alerts.resolved7d.length === 0 ? (
        <Empty>No alerts resolved in the last 7 days.</Empty>
      ) : (
        <AlertTable rows={s.alerts.resolved7d} resolved />
      )}
    </Panel>
  );
}

function Links() {
  return (
    <Panel title="Links" className="live-links">
      {LINK_GROUPS.map((g) => (
        <nav key={g.title} aria-label={g.title}>
          <h3>{g.title}</h3>
          <ul>
            {g.links.map((l) => (
              <li key={l.href}>
                {l.external ? (
                  <a href={l.href} rel="noopener noreferrer" target="_blank">
                    {l.label}
                  </a>
                ) : (
                  <a href={l.href}>{l.label}</a>
                )}
              </li>
            ))}
          </ul>
        </nav>
      ))}
    </Panel>
  );
}

export default function Status(_props: { route: string }) {
  const { api } = useLive();
  const { data, error } = useApi(async () => (await api.status()).data, [api], {
    refreshMs: REFRESH_MS,
  });
  return (
    <Page
      title="Status"
      intro="What the Closari indexer and API report, refreshed every 15 seconds. Times are Eastern."
    >
      {error ? <p className="live-warn live-page-warn">{errorText(error)}</p> : null}
      {data ? (
        <div className="live-col">
          <div className="live-page-grid">
            <div className="live-col">
              <Panel title="Indexer">
                <Figures rows={indexerRows(data)} />
              </Panel>
              <Alerts s={data} />
            </div>
            <div className="live-col">
              <Panel title="Services">
                <Figures rows={serviceRows(data)} />
              </Panel>
            </div>
          </div>
          <Panel title="Settlements, last 5 trading days">
            <SettlementTable rows={data.settlement} />
          </Panel>
        </div>
      ) : error ? null : (
        <Panel title="Indexer">
          <Empty>Loading…</Empty>
        </Panel>
      )}
      <Links />
    </Page>
  );
}
