import { units } from "@closari/core";
import { useState } from "react";
import { ApiError, errorText } from "../live/api/client.ts";
import type { Settlement as Bundle } from "../live/api/types.ts";
import { etDateTime, price8ToUsd } from "../live/format.ts";
import { FORMAT_OF } from "../live/markets.ts";
import {
  type BrowserCheck,
  CHAIN_VOID_NOTE,
  checkInBrowser,
  disagreement,
  levelHeading,
  levelText,
  RECOMPUTE_CELL,
  recomputeCell,
  recomputeText,
  SCOPE_NOTE,
  tierText,
  voidPricesText,
  voidText,
  winnerLabel,
} from "../live/proof.ts";
import { parseSettlementRoute } from "../live/records.ts";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, Page, Panel } from "./PageParts.tsx";
import { AddressText, CheckList, Facts, Notes, TxLink } from "./RecordParts.tsx";

const NO_RECORD = "No settlement record for this token and date.";
const STATE_TEXT = { TRADING: "Trading", RESOLVED: "Resolved", VOIDED: "Voided" } as const;

type Side = Bundle["close"];
type Sub = Side["submissions"][number];

function timeText(ts: number | null): string {
  return ts === null ? "—" : `${etDateTime(ts)} (unix ${ts})`;
}

function sourceText(s: Sub): string {
  if (s.source !== "unavailable") return s.source;
  return s.reason ? `unavailable: ${s.reason}` : "unavailable";
}

function Submissions({ subs, label }: { subs: Sub[]; label: string }) {
  if (subs.length === 0) return <Empty>No submissions.</Empty>;
  return (
    <div className="table-wrap">
      <table className="live-table" aria-label={label}>
        <thead>
          <tr>
            <th>Tier</th>
            <th>Price, token terms</th>
            <th>Confidence</th>
            <th>Publish time</th>
            <th>Source</th>
            <th>Transaction</th>
          </tr>
        </thead>
        <tbody>
          {subs.map((s, i) => (
            <tr key={s.tx} aria-current={i === subs.length - 1 ? "true" : undefined}>
              <td>
                {tierText(s.tier)}
                {i === subs.length - 1 ? " · decisive" : ""}
              </td>
              <td>{price8ToUsd(BigInt(s.price8))}</td>
              <td>±{price8ToUsd(BigInt(s.conf8))}</td>
              <td>{s.publishTime === null ? "—" : etDateTime(s.publishTime)}</td>
              <td>{sourceText(s)}</td>
              <td>
                <TxLink hash={s.tx} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SideFacts({ side, wad, what }: { side: Side; wad: bigint; what: string }) {
  // null only when no price was ever submitted (M5a core): shown as such, never as zero.
  const p8 = side.price8 === null ? null : BigInt(side.price8);
  const share = p8 === null || wad === 0n || p8 === 0n ? null : units.shareEquivalent(p8, wad);
  return (
    <Facts
      rows={[
        ["Tier", tierText(side.tier)],
        [`${what} price, token terms`, p8 === null ? "No price submitted" : price8ToUsd(p8)],
        [
          "Share-price equivalent",
          share === null ? "—" : `${price8ToUsd(share)} (${units.DISPLAY_ONLY})`,
        ],
        ["Confidence", side.conf8 === null ? "—" : `±${price8ToUsd(BigInt(side.conf8))}`],
        ["Publish time", timeText(side.publishTime)],
        ["Final", side.final ? "Yes" : "Not yet"],
        ["Final kind", side.finalKind ?? "—"],
        ["Final transaction", <TxLink key="tx" hash={side.finalTx} />],
        ["Day void", voidText(side.dayVoid)],
      ]}
    />
  );
}

function crossCheckText(c: Bundle["crossCheck"]): string {
  if (!c.available) return "No Chainlink round was available, so Pyth alone governs";
  if (!c.fresh) return "The Chainlink round was stale at the bell, so Pyth alone governs";
  return `Chainlink round within 15 minutes, difference ${c.diffBps ?? "—"} bps`;
}

function CrossCheck({ b }: { b: Bundle }) {
  const c = b.crossCheck;
  return (
    <Panel title="Chainlink cross-check">
      <p className="live-proof-line">{crossCheckText(c)}</p>
      <Facts
        rows={[
          ["Feed", <AddressText key="feed" address={b.clFeed} />],
          ["Round", c.roundId ?? "—"],
          ["Answer", c.answer8 === null ? "—" : price8ToUsd(BigInt(c.answer8))],
          ["Updated", timeText(c.updatedAt)],
        ]}
      />
    </Panel>
  );
}

function Markets({ b, browser }: { b: Bundle; browser: BrowserCheck | null }) {
  if (b.markets.length === 0) return <Empty>No markets for this token-day.</Empty>;
  return (
    <div className="table-wrap">
      <table className="live-table live-markets-table">
        <thead>
          <tr>
            <th>Market</th>
            <th>Kind</th>
            <th>Edges, token terms</th>
            <th>State</th>
            <th>Winner or void reason</th>
            <th>Void prices</th>
            <th>API recompute</th>
            {browser && <th>This browser</th>}
          </tr>
        </thead>
        <tbody>
          {b.markets.map((m, i) => (
            <tr key={m.address}>
              <td>
                <AddressText address={m.address} />
              </td>
              <td>{FORMAT_OF[m.kind as keyof typeof FORMAT_OF] ?? m.kind}</td>
              <td>{m.edges8.map((e) => price8ToUsd(BigInt(e))).join(", ")}</td>
              <td>{STATE_TEXT[m.state]}</td>
              <td>
                {m.state === "VOIDED"
                  ? `Void: ${voidText(m.voidReason)}`
                  : m.winner === null
                    ? "—"
                    : winnerLabel(m.kind as keyof typeof FORMAT_OF, m.edges8, m.winner)}
              </td>
              <td>{voidPricesText(m.kind as keyof typeof FORMAT_OF, m.edges8, m.voidPricesWad)}</td>
              <td className="live-wrap-cell">
                {m.recomputed === null ? RECOMPUTE_CELL.none : recomputeText(m.recomputed.matches)}
              </td>
              {browser && <td>{recomputeCell(browser.markets[i]?.matches ?? null)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LevelBlock({
  level,
  ok,
  checks,
  who,
}: {
  level: 0 | 1 | 2 | 3;
  ok: boolean;
  checks: Record<string, boolean>;
  who: string;
}) {
  // A failed check comes first, so the level is read as how far the checks reached.
  return (
    <div className="live-level">
      {!ok && <p className="live-warn">Not every check passed {who}.</p>}
      <p className="live-level-num">{levelHeading(level, ok)}</p>
      <p>{levelText(level, checks)}</p>
    </div>
  );
}

function ApiVerification({ v }: { v: Bundle["verification"] }) {
  return (
    <Panel title="API verification">
      {v ? (
        <>
          <LevelBlock level={v.level} ok={v.ok} checks={v.checks} who="on the API" />
          <p className="live-proof-line">
            {v.recomputeOk === null ? RECOMPUTE_CELL.none : recomputeText(v.recomputeOk)}
          </p>
          <CheckList checks={Object.entries(v.checks)} />
          <Notes notes={v.notes} />
          <p className="live-note">
            Verifier {v.verifier}, at block {v.verifiedAtBlock.toLocaleString("en-US")}.
          </p>
        </>
      ) : (
        <Empty>The API has not verified this bundle yet.</Empty>
      )}
      <p className="live-note">{CHAIN_VOID_NOTE}</p>
    </Panel>
  );
}

type Run =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done"; result: BrowserCheck }
  | { kind: "failed" };

function BrowserPanel({ b, run, onRun }: { b: Bundle; run: Run; onRun(): void }) {
  const result = run.kind === "done" ? run.result : null;
  const differs = result ? disagreement(b.verification, result) : null;
  return (
    <Panel title="Check in this browser" label="Browser check">
      {differs && (
        <div className="live-callout" role="alert">
          <p className="live-flag">Notice · Disagreement</p>
          <p>{differs}</p>
        </div>
      )}
      {result ? (
        <>
          <LevelBlock
            level={result.level}
            ok={result.ok}
            checks={Object.fromEntries(result.checks)}
            who="in this browser"
          />
          <p className="live-note">{SCOPE_NOTE}</p>
          <CheckList checks={result.checks} />
          <Notes notes={result.notes} />
          <p className="live-proof-line">{recomputeText(result.recomputeOk)}</p>
        </>
      ) : (
        <p className="live-note">
          Runs the verifier shipped with this site on the bundle above, in this browser.
        </p>
      )}
      {run.kind === "failed" && (
        <p className="live-warn">The check could not run on this bundle.</p>
      )}
      <button
        type="button"
        className="ticket-cta live-check-button"
        onClick={onRun}
        disabled={run.kind === "running"}
        aria-busy={run.kind === "running"}
      >
        <span>
          {run.kind === "running"
            ? "Checking…"
            : result
              ? "Check again in this browser"
              : "Check in this browser"}
        </span>
      </button>
    </Panel>
  );
}

function Record({ b }: { b: Bundle }) {
  const [run, setRun] = useState<Run>({ kind: "idle" });
  const wad = BigInt(b.multiplierSnapshot);
  const start = () => {
    setRun({ kind: "running" });
    checkInBrowser(b).then(
      (result) => setRun({ kind: "done", result }),
      () => setRun({ kind: "failed" }),
    );
  };
  return (
    <div className="live-col">
      <Panel title="Close">
        <SideFacts side={b.close} wad={wad} what="Close" />
      </Panel>
      <Panel title="Close submissions">
        <Submissions subs={b.close.submissions} label="Close submissions" />
      </Panel>
      <CrossCheck b={b} />
      {b.open && (
        <>
          <Panel title="Open (up/down markets)">
            <SideFacts side={b.open} wad={wad} what="Open" />
          </Panel>
          <Panel title="Open submissions">
            <Submissions subs={b.open.submissions} label="Open submissions" />
          </Panel>
        </>
      )}
      <Panel title="Markets">
        <Markets b={b} browser={run.kind === "done" ? run.result : null} />
      </Panel>
      <div className="live-proof-grid">
        <ApiVerification v={b.verification} />
        <BrowserPanel b={b} run={run} onRun={start} />
      </div>
    </div>
  );
}

export default function Settlement({ route }: { route: string }) {
  const { api } = useLive();
  const parsed = parseSettlementRoute(route);
  const [ticker, date] = parsed ?? ["", ""];
  const { data, error } = useApi(
    async () => (parsed ? (await api.settlement(ticker, date)).data : null),
    [api, ticker, date],
  );
  const missing = !parsed || (error instanceof ApiError && error.code === "NOT_FOUND");
  const title = parsed ? `${ticker} settlement, ${date}` : "Settlement";
  return (
    <Page
      title={title}
      intro={
        data ? (
          <>
            Close at {etDateTime(data.closeTs)}
            {data.open ? `; open at ${etDateTime(data.openTs)}` : ""}. Token{" "}
            <AddressText address={data.token} />, Pyth feed{" "}
            <code className="live-mono live-hash">{data.pythId}</code>.
          </>
        ) : undefined
      }
    >
      {data && !missing ? (
        <Record b={data} />
      ) : missing ? (
        <Panel title="Settlement">
          <Empty>{NO_RECORD}</Empty>
          <p className="live-note">
            <a href="/settlements">Recent settlements</a>
          </p>
        </Panel>
      ) : error ? (
        <Panel title="Settlement">
          <p className="live-warn">{errorText(error)}</p>
        </Panel>
      ) : (
        <Panel title="Settlement">
          <Empty>Loading…</Empty>
        </Panel>
      )}
    </Page>
  );
}
