import { type FormEvent, useState } from "react";
import { errorText } from "../live/api/client.ts";
import { settlementPath } from "../live/records.ts";
import { universe } from "../markets.js";
import { go } from "../shared.jsx";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, Page, Panel } from "./PageParts.tsx";
import { SettlementTable } from "./RecordParts.tsx";

const REFRESH_MS = 30_000;
const TICKERS = (universe as unknown as readonly { ticker: string }[]).map((a) => a.ticker);

function Picker({ latest }: { latest: string | null }) {
  const [ticker, setTicker] = useState(TICKERS[0] ?? "NVDA");
  const [date, setDate] = useState(latest ?? "");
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
          {TICKERS.map((t) => (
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
          onChange={(e) => setDate(e.target.value)}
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
  const latest = data?.settlements.reduce<string | null>(
    (m, s) => (m === null || s.date > m ? s.date : m),
    null,
  );
  return (
    <Page
      title="Settlements"
      intro="Each token-day's close, its markets and the proof bundle the API serves. Open one to check it in this browser."
    >
      <div className="live-col">
        <Panel title="Find a settlement">
          {data || error ? <Picker key={latest ?? ""} latest={latest ?? null} /> : null}
          {!data && !error && <Empty>Loading…</Empty>}
        </Panel>
        <Panel title="Recent token-days">
          {data ? (
            <SettlementTable rows={data.settlements} />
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
