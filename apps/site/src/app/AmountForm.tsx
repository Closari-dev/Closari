import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { flowErrorText, NODE_BUSY } from "../live/desk.ts";
import { Stopped } from "../live/tx/actions.ts";
import type { FlowDeps } from "../live/tx/flows.ts";
import { stepId, TxError, type TxStep } from "../live/tx/send.ts";
import { useLive } from "./context.ts";
import NetworkGuard from "./NetworkGuard.tsx";

export type Outcome = { ok: boolean; text: string };

/**
 * One write action at a time in the whole app (live/tx/actions.ts): hands the work the flow deps and a step callback (every step goes to
 * the tracker), then reports a sentence. `done` runs after success and after failure, so the page
 * re-reads what the chain now holds. While a node or the API puts the work off, the outcome says so and the work goes on
 * by itself after that (chain/patience.ts).
 */
export function useAction(done?: () => void, explain: (e: unknown) => string = flowErrorText) {
  const { startAction, pushStep, isPutOff } = useLive();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);
  const doneRef = useRef(done);
  doneRef.current = done;
  const explainRef = useRef(explain);
  explainRef.current = explain;

  const run = useCallback(
    async (
      /** As in the list of transactions. */
      label: string,
      work: (d: FlowDeps, onStep: (s: TxStep) => void) => Promise<string>,
    ) => {
      const started = startAction(label);
      if (typeof started === "string") {
        setOutcome({ ok: false, text: started });
        return;
      }
      const { deps, action } = started;
      setBusy(true);
      setOutcome(null);
      try {
        setOutcome({ ok: true, text: await work(deps, pushStep) });
      } catch (e) {
        const text = explainRef.current(e);
        setOutcome({ ok: false, text });
        // The form went away under the action, on the same page: the list says what the form cannot. A TxError is there already.
        const isTold = e instanceof TxError || (e instanceof Stopped && e.why === "left");
        if (!isMounted.current && !isTold) {
          const id = stepId(label);
          pushStep({ id, label, hash: null, status: "failed", block: null, error: text });
        }
      } finally {
        action.end();
        setBusy(false);
        doneRef.current?.();
      }
    },
    [startAction, pushStep],
  );
  const clear = useCallback(() => setOutcome(null), []);
  const shown = busy && isPutOff ? { ok: true, text: NODE_BUSY } : outcome;
  return { busy, outcome: shown, run, clear };
}

export function OutcomeLine({ outcome }: { outcome: Outcome | null }) {
  if (!outcome) return null;
  return (
    <p className={outcome.ok ? "live-ok" : "live-error"} role="status">
      {outcome.text}
    </p>
  );
}

export type PreviewLine = { label: string; value: string };

/**
 * Amount input, preview lines, and the action. `blocked` (geo, freeze) is a page fact shown in place
 * of the action even without a wallet; otherwise the action sits inside NetworkGuard, and `reason`
 * (the input) replaces the button.
 */
export default function AmountForm({
  id,
  label,
  unit,
  value,
  onChange,
  fill,
  preview,
  note,
  blocked,
  reason,
  action,
  busy,
  disabled = false,
  onSubmit,
  outcome,
}: {
  id: string;
  label: string;
  unit: string;
  value: string;
  onChange(v: string): void;
  /** A quick fill, such as the whole balance. */
  fill?: { label: string; value: string } | null;
  preview: PreviewLine[];
  note?: ReactNode;
  blocked: string | null;
  reason: string | null;
  action: string;
  busy: boolean;
  /** No reason to show yet (an empty input), but nothing to send either. */
  disabled?: boolean;
  onSubmit(): void;
  outcome: Outcome | null;
}) {
  const { contracts } = useLive();
  const reasonId = `${id}-reason`;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!busy && !disabled && !blocked && !reason) onSubmit();
  };
  return (
    <form className="live-amount" onSubmit={submit} noValidate>
      <label className="ticket-label" htmlFor={id}>
        {label}
      </label>
      <div className="qty-input">
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={busy}
          onChange={(e) => onChange(e.target.value.trim())}
          aria-describedby={blocked || reason ? reasonId : undefined}
        />
        <span>{unit}</span>
        {fill && (
          <button
            type="button"
            className="live-fill"
            disabled={busy}
            onClick={() => onChange(fill.value)}
          >
            {fill.label}
          </button>
        )}
      </div>
      {preview.length > 0 && (
        <dl className="live-lines">
          {preview.map((p) => (
            <div key={p.label}>
              <dt>{p.label}</dt>
              <dd>{p.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {note}
      {blocked ? (
        <p id={reasonId} className="ticket-error" role="status">
          {blocked}
        </p>
      ) : (
        <NetworkGuard>
          {/* Without the contracts NetworkGuard gives the reason, and disables the button. */}
          {reason && contracts ? (
            <p id={reasonId} className="ticket-error" role="status">
              {reason}
            </p>
          ) : (
            <button type="submit" className="ticket-cta" disabled={busy || disabled}>
              <span>{busy ? "Working…" : action}</span>
            </button>
          )}
        </NetworkGuard>
      )}
      <OutcomeLine outcome={outcome} />
    </form>
  );
}
