import { BASE, stockOf } from "@closari/core/chain";
import type { ReactNode } from "react";
import { getAddress } from "viem";
import type { AlertRow, StatusSettlement } from "../live/api/types.ts";
import { isTxHash, shortAddress } from "../live/format.ts";
import { ageText, proofCell, statusRecomputeCell, voidText } from "../live/proof.ts";
import { SEVERITY_TEXT, settlementPath } from "../live/records.ts";
import { useLive } from "./context.ts";
import "./records.css";

/** A transaction hash: a link when an explorer is configured (B38), otherwise text. */
export function TxLink({ hash }: { hash: string | null }) {
  const { cfg } = useLive();
  if (!hash) return <span>—</span>;
  // API data: only a well-formed hash becomes a link; anything else is shown as text.
  if (!cfg.explorerUrl || !isTxHash(hash))
    return <code className="live-mono live-hash">{hash}</code>;
  return (
    <a
      className="live-mono live-hash"
      href={`${cfg.explorerUrl}/tx/${hash}`}
      rel="noopener noreferrer"
      target="_blank"
    >
      {hash}
    </a>
  );
}

/** An address in checksummed form, as text. */
export function AddressText({ address }: { address: string }) {
  let shown = address;
  try {
    shown = getAddress(address);
  } catch {
    // not an address: shown as the API sent it
  }
  return <code className="live-mono live-hash">{shown}</code>;
}

/** An address shortened to 0x58db…1CE3, the full checksummed address in its title and, when an explorer is
 *  configured, in its link. */
export function ShortAddress({ address }: { address: string }) {
  const { cfg } = useLive();
  let full = address;
  try {
    full = getAddress(address);
  } catch {
    return <code className="live-mono live-hash">{address}</code>;
  }
  if (!cfg.explorerUrl)
    return (
      <code className="live-mono" title={full}>
        {shortAddress(full)}
      </code>
    );
  return (
    <a
      className="live-mono"
      href={`${cfg.explorerUrl}/address/${full}`}
      title={full}
      rel="noopener noreferrer"
      target="_blank"
    >
      {shortAddress(full)}
    </a>
  );
}

/** The stock's token and, on Base, Closari's reader contract for it. The API and the contracts give the reader's address
 *  where they speak of the token; a visitor sees Coinbase's token as the token and the reader as what it is. */
export function StockToken({ address }: { address: string }) {
  const { cfg } = useLive();
  const onBase = cfg.chainId === BASE.id;
  const stock = onBase ? stockOf(address) : undefined;
  // On Base the record's address is a reader contract, so one that this build does not know is not called a token.
  if (!stock)
    return (
      <>
        {onBase ? "Stock read through the contract" : "Token"} <AddressText address={address} />
      </>
    );
  return (
    <>
      Token {stock.symbol}, issued by Coinbase: <ShortAddress address={stock.token} />
      {stock.view && (
        <>
          . Read through Closari’s own reader contract, which is not a token and not for sale:{" "}
          <ShortAddress address={stock.view} />
        </>
      )}
    </>
  );
}

/** Label and value rows on the figures style; values may hold links. */
export function Facts({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <dl className="live-figures live-facts">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Named checks with "pass" or "fail" as text and a mark beside it. */
export function CheckList({ checks }: { checks: readonly [string, boolean][] }) {
  if (checks.length === 0) return <p className="live-empty">No checks reported.</p>;
  return (
    <ul className="live-checks">
      {checks.map(([name, ok]) => (
        <li key={name} data-result={ok ? "pass" : "fail"}>
          <code>{name}</code>
          <span>
            <span className="live-check-mark" aria-hidden="true">
              {ok ? "✓" : "✗"}
            </span>
            {ok ? "pass" : "fail"}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function Notes({ notes }: { notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return (
    <ul className="live-proof-notes" aria-label="Notes">
      {notes.map((n) => (
        <li key={n}>{n}</li>
      ))}
    </ul>
  );
}

/** Severity as a word and a shape, not colour alone. */
export function Severity({ level }: { level: AlertRow["severity"] }) {
  return <span className={`live-sev live-sev-${level}`}>{SEVERITY_TEXT[level]}</span>;
}

/** Recent token-days from /v1/status, each linked to its settlement page. */
export function SettlementTable({ rows, caption }: { rows: StatusSettlement[]; caption?: string }) {
  if (rows.length === 0) return <p className="live-empty">No settled token-days yet.</p>;
  const sorted = [...rows].sort(
    (a, b) =>
      (a.date < b.date ? 1 : a.date > b.date ? -1 : 0) ||
      (a.ticker ?? a.token).localeCompare(b.ticker ?? b.token),
  );
  return (
    <div className="table-wrap">
      <table className="live-table">
        {caption && <caption>{caption}</caption>}
        <thead>
          <tr>
            <th>Date</th>
            <th>Token</th>
            <th>Round age at the bell</th>
            <th>Final</th>
            <th>Day void</th>
            <th>Proof</th>
            <th>Recompute</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((s) => (
            <tr key={`${s.date}:${s.token}`}>
              <td>
                {s.ticker ? (
                  <a
                    href={settlementPath(s.ticker, s.date)}
                    aria-label={`${s.ticker} settlement for ${s.date}`}
                  >
                    {s.date}
                  </a>
                ) : (
                  s.date
                )}
              </td>
              <td>{s.ticker ?? <AddressText address={s.token} />}</td>
              <td>{s.roundAgeAtBellSec === null ? "—" : ageText(s.roundAgeAtBellSec)}</td>
              <td>{s.final ? "Final" : "Not final"}</td>
              <td>{voidText(s.dayVoid)}</td>
              <td>{proofCell(s.proofLevel, s.verifyOk)}</td>
              <td>{statusRecomputeCell(s)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
