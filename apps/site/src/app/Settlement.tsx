import { settlement, units } from "@closari/core";
import { useState } from "react";
import type { PublicClient } from "viem";
import { ApiError, errorText } from "../live/api/client.ts";
import type { Settlement as Bundle } from "../live/api/types.ts";
import { etDateTime, price8ToUsd } from "../live/format.ts";
import { FORMAT_OF } from "../live/markets.ts";
import {
  afterText,
  ageText,
  type BrowserCheck,
  CHAIN_NOTE,
  CHAIN_SKIPPED_TEXT,
  CHAIN_VOID_NOTE,
  type CheckRun,
  checkInBrowser,
  disagreement,
  finalKindText,
  guardRows,
  levelHeading,
  levelText,
  OFFLINE_NOTE,
  RECOMPUTE_CELL,
  recomputeCell,
  recomputeText,
  roundIdText,
  tieZonesText,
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
const NO_ROUND_EXPIRED =
  "No round: nobody settled the close within 2 hours of the bell, so the day expired as a void.";
const NO_ROUND = "This record carries no close round.";
const STATE_TEXT = { TRADING: "Trading", RESOLVED: "Resolved", VOIDED: "Voided" } as const;

function timeText(ts: number | null): string {
  return ts === null ? "—" : `${etDateTime(ts)} (unix ${ts})`;
}

/** The share-price equivalent of a token-terms price, display only (C18). */
function shareText(p8: bigint, wad: bigint): string {
  if (wad === 0n || p8 <= 0n) return "—";
  return `${price8ToUsd(units.shareEquivalent(p8, wad))} (${units.DISPLAY_ONLY})`;
}

function CloseFacts({ b }: { b: Bundle }) {
  const c = b.close;
  const expired = c.finalKind === "expired";
  const p8 = BigInt(c.price8);
  return (
    <Facts
      rows={[
        ["Settlement price, token terms", expired ? "None: the day expired" : price8ToUsd(p8)],
        ["Share-price equivalent", expired ? "—" : shareText(p8, BigInt(b.multiplierSnapshot))],
        ["Final", c.final ? "Yes" : "Not yet"],
        ["How it became final", finalKindText(c.finalKind)],
        ["Final transaction", <TxLink key="tx" hash={c.finalTx} />],
        ["Settled by", c.settler === null ? "—" : <AddressText key="by" address={c.settler} />],
        ["Day void", voidText(c.dayVoid)],
      ]}
    />
  );
}

function RoundFacts({ b }: { b: Bundle }) {
  const r = b.close.round;
  if (!r) return <Empty>{b.close.finalKind === "expired" ? NO_ROUND_EXPIRED : NO_ROUND}</Empty>;
  return (
    <Facts
      rows={[
        ["Feed (Chainlink proxy)", <AddressText key="feed" address={b.clFeed} />],
        ["Round", roundIdText(r.roundId, r.phase)],
        ["Answer, token terms", price8ToUsd(BigInt(r.answer))],
        ["Share-price equivalent", shareText(BigInt(r.answer), BigInt(b.multiplierSnapshot))],
        ["Observed at", timeText(r.startedAt)],
        ["Written at", timeText(r.updatedAt)],
        ["Age at the bell", ageText(r.ageAtBellSec)],
        ["After this round", afterText(b.close.after)],
        ["Latest round when the day settled", b.close.latestRoundIdAtSettle ?? "—"],
      ]}
    />
  );
}

function Markets({ b, browser }: { b: Bundle; browser: CheckRun | null }) {
  if (b.markets.length === 0) return <Empty>No markets for this token-day.</Empty>;
  return (
    <div className="table-wrap">
      <table className="live-table live-markets-table">
        <thead>
          <tr>
            <th>Market</th>
            <th>Kind</th>
            <th>Edges, token terms</th>
            <th>Tie zones, token terms</th>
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
              <td className="live-wrap-cell">{tieZonesText(m.tieZones8)}</td>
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
                {/* The short cell text keeps the table narrow; a market still trading is not final. */}
                {m.recomputed === null
                  ? RECOMPUTE_CELL.none
                  : m.recomputed.matches === null
                    ? recomputeText(null)
                    : recomputeCell(m.recomputed.matches)}
              </td>
              {browser && (
                <td className="live-wrap-cell">
                  {recomputeCell(browser.markets[i]?.matches ?? null)}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function LevelBlock({ level, ok, who }: { level: 0 | 1 | 2 | 3; ok: boolean; who: string }) {
  // A failed check comes before the level, so the level is read as how far the checks reached.
  return (
    <div className="live-level">
      {!ok && <p className="live-warn">Not every check passed {who}.</p>}
      <p className="live-level-num">{levelHeading(level, ok)}</p>
      <p>{levelText(level)}</p>
    </div>
  );
}

function ApiVerification({ v }: { v: Bundle["verification"] }) {
  return (
    <Panel title="API verification">
      {v ? (
        <>
          <LevelBlock level={v.level} ok={v.ok} who="on the API" />
          <p className="live-proof-line">
            {v.recomputeOk === null ? RECOMPUTE_CELL.none : recomputeText(v.recomputeOk)}
          </p>
          <CheckList checks={Object.entries(v.checks)} />
          <Notes notes={v.notes} />
          <p className="live-note">
            Verifier {v.verifier}, chain reads: {v.rpc}, at block{" "}
            {v.verifiedAtBlock.toLocaleString("en-US")}.
          </p>
        </>
      ) : (
        <Empty>The API has not verified this record yet.</Empty>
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

function RunBlock({ r, who, note }: { r: CheckRun; who: string; note: string }) {
  return (
    <>
      <LevelBlock level={r.level} ok={r.ok} who={who} />
      <p className="live-note">{note}</p>
      <CheckList checks={r.checks} />
      <Notes notes={r.notes} />
      <p className="live-proof-line">{recomputeText(r.recomputeOk)}</p>
    </>
  );
}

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
          <h3 className="live-subhead">On the record alone</h3>
          <RunBlock r={result.offline} who="on the record" note={OFFLINE_NOTE} />
          <h3 className="live-subhead">Against the chain</h3>
          {result.chain ? (
            <RunBlock r={result.chain} who="against the chain" note={CHAIN_NOTE} />
          ) : (
            <p className="live-note">
              {result.skipped ? CHAIN_SKIPPED_TEXT[result.skipped] : "Not run."}
            </p>
          )}
        </>
      ) : (
        <p className="live-note">
          Runs the verifier shipped with this site on the record above, in this browser: on the
          record alone, then against the Chainlink feed through this site's network connection.
        </p>
      )}
      {run.kind === "failed" && (
        <p className="live-warn">The check could not run on this record.</p>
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

function Record({ b, reader }: { b: Bundle; reader: PublicClient }) {
  const [run, setRun] = useState<Run>({ kind: "idle" });
  const start = () => {
    setRun({ kind: "running" });
    checkInBrowser(b, reader).then(
      (result) => setRun({ kind: "done", result }),
      () => setRun({ kind: "failed" }),
    );
  };
  const done = run.kind === "done" ? run.result : null;
  return (
    <div className="live-col">
      <Panel title="How this price is set">
        <p>{settlement.SETTLEMENT_RULE}</p>
        <p>{settlement.VOID_RULE}</p>
        <p className="live-note">{settlement.FEED_STEP_NOTE}</p>
      </Panel>
      <Panel title="Close">
        <CloseFacts b={b} />
      </Panel>
      <Panel title="Close round">
        <RoundFacts b={b} />
      </Panel>
      <Panel title="Guards and band">
        <Facts rows={guardRows(b.close.guards, b.tieBandBps)} />
      </Panel>
      <Panel title="Markets">
        <Markets b={b} browser={done ? (done.chain ?? done.offline) : null} />
      </Panel>
      <div className="live-proof-grid">
        <ApiVerification v={b.verification} />
        <BrowserPanel b={b} run={run} onRun={start} />
      </div>
    </div>
  );
}

export default function Settlement({ route }: { route: string }) {
  const { api, reader } = useLive();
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
            Bell at {etDateTime(data.closeTs)}. Token <AddressText address={data.token} />,
            Chainlink feed <AddressText address={data.clFeed} />.
          </>
        ) : undefined
      }
    >
      {data && !missing ? (
        <Record b={data} reader={reader} />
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
