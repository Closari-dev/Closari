import { type FormEvent, useState } from "react";
import { errorText } from "../live/api/client.ts";
import type { StatusSettlement } from "../live/api/types.ts";
import { latestFinalDay, settlementPath } from "../live/records.ts";
import { launch } from "../markets.js";
import { go } from "../shared.jsx";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, Page, Panel } from "./PageParts.tsx";
import { SettlementTable } from "./RecordParts.tsx";

const REFRESH_MS = 30_000;
/** The launch's stocks, and every other one that the API has a day of. */
const tickersOf = (rows: readonly StatusSettlement[]): string[] => [
  ...new Set([...launch.tickers, ...rows.flatMap((r) => r.ticker ?? [])]),
];

/** Opens on the token's last final day. A date the reader sets stays, also when a refresh brings a newer day. */
export function Picker({ rows }: { rows: readonly StatusSettlement[] }) {
  const [ticker, setTicker] = useState(launch.tickers[0] ?? "NVDA");
  const [picked, setPicked] = useState<string | null>(null);
  const date = picked ?? latestFinalDay(rows, ticker) ?? "";
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) go(settlementPath(ticker, date));
  };
  return (
    <form className="live-picker" onSubmit={submit} aria-label="Find a settlement">
      <div className="live-picker-field">
        <label htmlFor="settlement-ticker">Token</label>
        <select id="settlement-ticker" value={ticker} onChange={(e) => setTicker(e.target.value)}>
          {tickersOf(rows).map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </div>
      <div className="live-picker-field">
        <label htmlFor="settlement-date">Trading day</label>
        <input
          id="settlement-date"
          type="date"
          value={date}
          onChange={(e) => setPicked(e.target.value)}
          required
        />
      </div>
      <button type="submit" className="bracket" disabled={!valid}>
        <span>Open settlement</span>
      </button>
    </form>
  );
}

export default function Settlements(_props: { route: string }) {
  const { api } = useLive();
  const { data, error } = useApi(async () => (await api.status()).data, [api], {
    refreshMs: REFRESH_MS,
  });
  return (
    <Page
      title="Settlements"
      intro="Each token-day's close, its markets and the proof bundle the API serves. Open one to check it in this browser."
    >
      <div className="live-col">
        <Panel title="Find a settlement">
          {data || error ? <Picker rows={data?.settlement ?? []} /> : null}
          {!data && !error && <Empty>Loading…</Empty>}
        </Panel>
        <Panel title="Recent token-days">
          {data ? (
            <SettlementTable rows={data.settlement} />
          ) : error ? (
            <p className="live-warn">{errorText(error)}</p>
          ) : (
            <Empty>Loading…</Empty>
          )}
          {data && error ? <p className="live-warn">{errorText(error)}</p> : null}
        </Panel>
      </div>
    </Page>
  );
}
