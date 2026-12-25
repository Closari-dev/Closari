import { settlement } from "@closari/core";
import { type ReactNode, useState } from "react";
import type { PublicClient } from "viem";
import { ApiError, errorText } from "../live/api/client.ts";
import type { Settlement as Bundle } from "../live/api/types.ts";
import { etDateTime, price8ToUsd } from "../live/format.ts";
import { FORMAT_OF } from "../live/markets.ts";
import {
  afterText,
  ageText,
  type BrowserCheck,
  browserRun,
  CHAIN_SKIPPED_TEXT,
  type CheckRun,
  chainNote,
  checkInBrowser,
  disagreement,
  finalKindText,
  guardRows,
  incompleteReason,
  levelHeading,
  marketCell,
  OFFLINE_NOTE,
  openingLine,
  paysOpening,
  priceRows,
  recomputeText,
  roundIdText,
  shareText,
  voidPricesText,
  voidText,
  winnerLabel,
} from "../live/proof.ts";
import { parseSettlementRoute } from "../live/records.ts";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import { Empty, Page, Panel } from "./PageParts.tsx";
import {
  AddressText,
  CheckList,
  Facts,
  Notes,
  ShortAddress,
  StockToken,
  TxLink,
} from "./RecordParts.tsx";

const NO_RECORD = "Not settled yet, or no record for this token and date.";
const NO_ROUND_EXPIRED =
  "No round: nobody settled the close within 2 hours of the bell, so the day expired as a void.";
const NO_ROUND = "This record carries no close round.";
const STATE_TEXT = { TRADING: "Not final yet", RESOLVED: "Resolved", VOIDED: "Voided" } as const;

function timeText(ts: number | null): string {
  return ts === null ? "—" : `${etDateTime(ts)} (unix ${ts})`;
}

function CloseFacts({ b }: { b: Bundle }) {
  const c = b.close;
  return (
    <Facts
      rows={[
        ...priceRows(b),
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

type MarketFacts = {
  key: string;
  address: string;
  kind: string;
  edges: { edge: string; zone: string }[];
  result: string;
  voidPrices: string | null;
  /** What this browser found about them. */
  openings: string | null;
  api: string;
  browser: string | null;
};

/** One market's fields, in words: shared by the desktop table and the phone cards. */
export function marketFacts(
  b: Bundle,
  browser: CheckRun | null,
  openings: BrowserCheck["openings"] = new Map(),
): MarketFacts[] {
  // A void for a flag that a run did not read is the record's word, and so is every guardian void.
  const word = (read: boolean) =>
    settlement.unreadFlag({ flagsRead: read, dayVoid: b.close.dayVoid }) !== null;
  const api = word(settlement.flagsRead(b.verification?.checks ?? {}));
  const here = word(browser?.flagsRead ?? false);
  return b.markets.map((m, i) => {
    const guardian = m.voidReason === "GUARDIAN";
    const kind = m.kind as keyof typeof FORMAT_OF;
    const vp = voidPricesText(kind, m.edges8, m.voidPricesWad);
    return {
      key: m.address,
      address: m.address,
      kind: FORMAT_OF[kind] ?? m.kind,
      edges: m.edges8.map((e, j) => {
        const z = m.tieZones8[j];
        return {
          edge: price8ToUsd(BigInt(e)),
          zone: z ? `${price8ToUsd(BigInt(z[0]))} – ${price8ToUsd(BigInt(z[1]))}` : "—",
        };
      }),
      result:
        m.state === "VOIDED"
          ? `Voided: ${voidText(m.voidReason)}`
          : m.winner === null
            ? STATE_TEXT[m.state]
            : `${STATE_TEXT[m.state]}: ${winnerLabel(kind, m.edges8, m.winner)}`,
      voidPrices: vp === "—" ? null : `${vp}${paysOpening(m) ? " (opening prices)" : ""}`,
      openings: openingLine(openings.get(m.address.toLowerCase())),
      // The short cell text keeps the table inside its panel.
      api: marketCell(m.recomputed !== null, m.recomputed?.matches ?? null, guardian || api),
      browser: browser
        ? marketCell(
            browser.recomputeOk !== null,
            browser.markets[i]?.matches ?? null,
            guardian || here,
          )
        : null,
    };
  });
}

function EdgeLines({ f }: { f: MarketFacts }) {
  return (
    <>
      {f.edges.map((e) => (
        <span className="live-line" key={e.edge}>
          {e.edge} <span className="live-muted">void {e.zone}</span>
        </span>
      ))}
    </>
  );
}

function ResultLines({ f }: { f: MarketFacts }) {
  return (
    <>
      <span className="live-line">{f.result}</span>
      {f.voidPrices && <span className="live-line live-muted">Void prices {f.voidPrices}</span>}
      {f.openings && <span className="live-line live-muted">{f.openings}</span>}
    </>
  );
}

/** Desktop: a table that fits its panel (short addresses; edges with their tie zones; void prices under the result).
 *  Phone (under 768 px): one card per market with every field. */
function Markets({
  b,
  browser,
  openings,
}: {
  b: Bundle;
  browser: CheckRun | null;
  openings: BrowserCheck["openings"] | undefined;
}) {
  if (b.markets.length === 0) return <Empty>No markets for this token-day.</Empty>;
  const rows = marketFacts(b, browser, openings);
  const card = (f: MarketFacts): [string, ReactNode][] => [
    ["Market", <ShortAddress key="a" address={f.address} />],
    ["Kind", f.kind],
    ["Edges and tie zones, token terms", <EdgeLines key="e" f={f} />],
    ["Result", <ResultLines key="r" f={f} />],
    ["API recompute", f.api],
    ...(f.browser === null ? [] : [["This browser", f.browser] as [string, ReactNode]]),
  ];
  return (
    <>
      <div className="table-wrap live-markets-wide">
        <table className="live-table live-markets-table">
          <thead>
            <tr>
              <th>Market</th>
              <th>Kind</th>
              <th>Edges and tie zones, token terms</th>
              <th>Result</th>
              <th>API recompute</th>
              {browser && <th>This browser</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((f) => (
              <tr key={f.key}>
                <td>
                  <ShortAddress address={f.address} />
                </td>
                <td>{f.kind}</td>
                <td className="live-settle-cell">
                  <EdgeLines f={f} />
                </td>
                <td className="live-settle-cell">
                  <ResultLines f={f} />
                </td>
                <td className="live-settle-cell">{f.api}</td>
                {browser && <td className="live-settle-cell">{f.browser}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="live-market-cards" aria-label="Markets">
        {rows.map((f) => (
          <li key={f.key}>
            <Facts rows={card(f)} />
          </li>
        ))}
      </ul>
    </>
  );
}

function LevelBlock({
  v,
  record,
  by,
  who,
}: {
  v: { level: 0 | 1 | 2 | 3; ok: boolean; flagsRead: boolean };
  record: settlement.RecordView;
  /** Who read the feed for this result. */
  by: settlement.FeedReader;
  who: string;
}) {
  // A failed check comes before the level, so the level is read as how far the checks reached.
  return (
    <div className="live-level">
      {!v.ok && <p className="live-warn">Not every check passed {who}.</p>}
      <p className="live-level-num">{levelHeading(v.level, v.ok)}</p>
      <p>
        {settlement.levelText({ ...record, level: v.level, ok: v.ok, flagsRead: v.flagsRead }, by)}
      </p>
    </div>
  );
}

function ApiVerification({ b }: { b: Bundle }) {
  const v = b.verification && {
    ...b.verification,
    flagsRead: settlement.flagsRead(b.verification.checks),
  };
  const record = settlement.recordView(b);
  return (
    <Panel title="API verification">
      {v ? (
        <>
          <LevelBlock v={v} record={record} by="indexer" who="on the API" />
          <p className="live-proof-line">{recomputeText(v, record)}</p>
          <CheckList checks={Object.entries(v.checks)} />
          <Notes notes={v.notes} />
          <p className="live-note">
            Verifier {v.verifier}, chain reads: {v.rpc}
            {v.rpc !== "none" && `, at block ${v.verifiedAtBlock.toLocaleString("en-US")}`}.
          </p>
        </>
      ) : (
        <Empty>The API has not verified this record yet.</Empty>
      )}
    </Panel>
  );
}

type Run =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done"; result: BrowserCheck }
  | { kind: "failed" };

function RunBlock({
  r,
  record,
  who,
  note,
}: {
  r: CheckRun;
  record: settlement.RecordView;
  who: string;
  note: string;
}) {
  return (
    <>
      <LevelBlock v={r} record={record} by="browser" who={who} />
      <p className="live-note">{note}</p>
      <CheckList checks={r.checks} />
      <Notes notes={r.notes} />
      <p className="live-proof-line">{recomputeText(r, record)}</p>
    </>
  );
}

export function BrowserPanel({ b, run, onRun }: { b: Bundle; run: Run; onRun(): void }) {
  const result = run.kind === "done" ? run.result : null;
  const differs = result ? disagreement(b.verification, result) : null;
  const record = settlement.recordView(b);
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
          <RunBlock r={result.offline} record={record} who="on the record" note={OFFLINE_NOTE} />
          <h3 className="live-subhead">Against the chain</h3>
          {result.chain ? (
            <RunBlock
              r={result.chain}
              record={record}
              who="against the chain"
              note={chainNote(result.chain)}
            />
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

export function SettlementRecord({ b, reader }: { b: Bundle; reader: PublicClient }) {
  const [run, setRun] = useState<Run>({ kind: "idle" });
  const start = () => {
    setRun({ kind: "running" });
    checkInBrowser(b, reader).then(
      (result) => setRun({ kind: "done", result }),
      () => setRun({ kind: "failed" }),
    );
  };
  const done = run.kind === "done" ? run.result : null;
  const reason = incompleteReason(b);
  if (reason !== null)
    return (
      <Panel title="Settlement">
        <p className="live-warn">
          Closari's indexer stored this record as incomplete: {reason}. Its price, round and markets
          cannot be shown or checked here.
        </p>
      </Panel>
    );
  return (
    <div className="live-col">
      <Panel title="How this price is set">
        <div className="live-rule">
          <p>{settlement.SETTLEMENT_RULE}</p>
          <p>{settlement.HALT_RULE}</p>
          <p>{settlement.VOID_RULE}</p>
        </div>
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
        <Markets b={b} browser={done ? browserRun(done) : null} openings={done?.openings} />
      </Panel>
      <div className="live-proof-grid">
        <ApiVerification b={b} />
        <BrowserPanel b={b} run={run} onRun={start} />
      </div>
    </div>
  );
}

export function NoRecord() {
  return (
    <Panel title="Settlement">
      <Empty>{NO_RECORD}</Empty>
      <p className="live-note">
        <a href="/settlements">Recent settlements</a>
      </p>
    </Panel>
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
        data && incompleteReason(data) === null ? (
          <>
            Bell at {etDateTime(data.closeTs)}. <StockToken address={data.token} />. Chainlink feed{" "}
            <AddressText address={data.clFeed} />.
          </>
        ) : undefined
      }
    >
      {data && !missing ? (
        <SettlementRecord b={data} reader={reader} />
      ) : missing ? (
        <NoRecord />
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
