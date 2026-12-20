import { type TxStep, UNKNOWN_TEXT } from "../live/tx/send.ts";
import { useLive } from "./context.ts";

function sentence(s: TxStep): string {
  const detail = s.error ? `: ${s.error}` : "";
  switch (s.status) {
    case "wallet":
      return "Waiting for the wallet";
    case "sent":
      return "Sent";
    case "confirmed":
      return s.block !== null ? `Confirmed in block ${s.block}` : "Confirmed";
    case "reverted":
      return `Reverted${detail}`;
    case "cancelled":
      return "Cancelled in the wallet";
    case "failed":
      return `Failed${detail}`;
    case "unknown":
      return UNKNOWN_TEXT;
  }
}

function Hash({ hash, explorerUrl }: { hash: string; explorerUrl: string | null }) {
  if (!explorerUrl) return <code className="live-mono live-hash">{hash}</code>;
  return (
    <a
      className="live-mono live-hash"
      href={`${explorerUrl}/tx/${hash}`}
      rel="noopener noreferrer"
      target="_blank"
    >
      {hash}
    </a>
  );
}

/** Fixed panel, bottom right. The live region stays mounted so new steps are announced. */
export default function TxTracker() {
  const { steps, clearSteps, cfg } = useLive();
  return (
    <div className="live-tx" aria-live="polite">
      {steps.length > 0 && (
        <section className="live-tx-panel" aria-label="Transactions">
          <div className="live-tx-top">
            <p className="eyebrow">Transactions</p>
            <button type="button" className="bracket" onClick={clearSteps}>
              <span>Dismiss</span>
            </button>
          </div>
          <ol>
            {steps.map((s) => (
              <li key={s.id} data-status={s.status}>
                <strong>{s.label}</strong>
                <span>{sentence(s)}</span>
                {s.hash && <Hash hash={s.hash} explorerUrl={cfg.explorerUrl} />}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
