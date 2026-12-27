import { useEffect, useRef } from "react";
import { isTxHash } from "../live/format.ts";
import { isOpenStep } from "../live/tx/actions.ts";
import { SENT_TEXT, type TxStep, UNKNOWN_TEXT } from "../live/tx/send.ts";
import { useLive } from "./context.ts";

function sentence(s: TxStep): string {
  const detail = s.error ? `: ${s.error}` : "";
  switch (s.status) {
    case "wallet":
      return s.error ? `Waiting for the wallet. ${s.error}` : "Waiting for the wallet";
    case "sent":
      return "Sent, waiting for confirmation";
    case "confirmed":
      return s.block !== null ? `Confirmed in block ${s.block}` : "Confirmed";
    case "reverted":
      return `Reverted${detail}`;
    case "cancelled":
      return "Cancelled in the wallet";
    case "failed":
      return `Failed${detail}`;
    case "stopped":
      return s.error ?? "Stopped";
    case "unknown":
      return s.hash ? SENT_TEXT : UNKNOWN_TEXT;
  }
}

function Hash({ hash, explorerUrl }: { hash: string; explorerUrl: string | null }) {
  // Only a well-formed hash becomes a link; anything else is shown as text.
  if (!explorerUrl || !isTxHash(hash)) return <code className="live-mono live-hash">{hash}</code>;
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
  const panel = useRef<HTMLElement>(null);
  const open = steps.length > 0;
  // The panel is fixed over the page: while it shows, the page ends with room for it, so the last
  // controls (bottom right) can still be scrolled clear of it.
  useEffect(() => {
    const el = panel.current;
    const root = document.documentElement;
    if (!open || !el) return;
    const reserve = () =>
      root.style.setProperty("--live-tx-space", `${Math.ceil(el.offsetHeight) + 32}px`);
    reserve();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(reserve) : null;
    ro?.observe(el);
    return () => {
      ro?.disconnect();
      root.style.removeProperty("--live-tx-space");
    };
  }, [open]);
  return (
    <div className="live-tx" aria-live="polite">
      {open && (
        <section ref={panel} className="live-tx-panel" aria-label="Transactions">
          <div className="live-tx-top">
            <p className="eyebrow">Transactions</p>
            {!steps.every(isOpenStep) && (
              <button type="button" className="bracket" onClick={clearSteps}>
                <span>Dismiss</span>
              </button>
            )}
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
