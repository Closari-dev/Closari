import { useEffect, useRef, useState } from "react";
import { flowErrorText, refusalText, SIGNED_EXPIRED_TEXT, signedOrderOpen } from "../live/desk.ts";
import { etTime, formatShares, formatUsdg, wadToCents } from "../live/format.ts";
import type { MarketView } from "../live/markets.ts";
import { buy, RelayRefused, sell, sendSignedBuy } from "../live/tx/flows.ts";
import { GuardError } from "../live/tx/guard.ts";
import type { TxStep } from "../live/tx/send.ts";
import { Icon } from "../shared.jsx";
import { useLive } from "./context.ts";
import type { Review } from "./LiveTicket.tsx";

// Verbatim from the paper review in Terminal.jsx.
const WIN_SENTENCE = "A winning share pays 1 USDG. A losing share pays 0. ";
const VOID_SENTENCE =
  "On a void, shares redeem at their time-weighted price and fees are refunded. The standard window is the final 60 minutes of trading. A guardian void uses the market’s full trading life.";

const RELAY_PATH = "Signed order, sent by the Closari relayer: no gas from you";
const WALLET_PATH = "Sent from your wallet. Your wallet shows the network fee.";

function stepText(s: TxStep): string {
  switch (s.status) {
    case "wallet":
      return "waiting for the wallet";
    case "sent":
      return "sent, waiting for a block";
    case "confirmed":
      return s.block !== null ? `confirmed in block ${s.block}` : "done";
    case "cancelled":
      return "cancelled in the wallet";
    case "unknown":
      return "not confirmed yet";
    default:
      return s.error ?? s.status;
  }
}

export default function ReviewDialog({
  review,
  view,
  blockTs,
  onClose,
  onFilled,
  onStale,
}: {
  review: Review | null;
  view: MarketView;
  blockTs: number | null;
  onClose(): void;
  /** A fill landed; the text is the ticket notice. */
  onFilled(text: string): void;
  /** The on-chain price moved past the limit: fetch a new quote. */
  onStale(): void;
}) {
  const { flowDeps, pushStep, status } = useLive();
  const modal = useRef<HTMLDialogElement | null>(null);
  const [running, setRunning] = useState(false);
  const [step, setStep] = useState<TxStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState<RelayRefused | null>(null);
  const relayAllowed = !!status?.relay.enabled && !status.relay.paused;

  useEffect(() => {
    const el = modal.current;
    if (!el) return;
    if (review) {
      setStep(null);
      setError(null);
      setRefused(null);
      if (!el.open) el.showModal();
    } else if (el.open) {
      el.close();
    }
  }, [review]);

  if (!review) {
    return (
      <dialog className="review-modal" ref={modal} onClose={onClose} aria-label="Order review" />
    );
  }
  const r = review;
  const label = view.labels[r.outcome] ?? `Outcome ${r.outcome + 1}`;
  const buying = r.side === "buy";
  const count = formatShares(r.shares);
  const q = r.quote;

  const onStep = (s: TxStep) => {
    pushStep(s);
    setStep(s);
  };

  async function run(work: () => Promise<string>) {
    if (running) return;
    setRunning(true);
    setError(null);
    try {
      const text = await work();
      onFilled(text);
    } catch (e) {
      if (e instanceof RelayRefused) {
        setRefused(e);
      } else {
        setError(flowErrorText(e));
        if (e instanceof GuardError && e.check === "quote.bound") onStale();
      }
    } finally {
      setRunning(false);
    }
  }

  function confirm() {
    const deps = flowDeps();
    if (!deps) {
      setError("Connect a wallet on the right network first.");
      return;
    }
    void run(async () => {
      if (buying) {
        const res = await buy(
          deps,
          {
            market: view.address,
            outcome: r.outcome,
            shares: r.shares,
            quotedTotal: BigInt(q.total),
            slippageBps: r.slippageBps,
            haltTs: view.haltTs,
            relayAllowed,
          },
          onStep,
        );
        const path =
          res.path === "relay" ? "Sent by the Closari relayer." : "Sent from your wallet.";
        return `Bought ${count} ${label} shares. ${path}`;
      }
      await sell(
        deps,
        {
          market: view.address,
          outcome: r.outcome,
          shares: r.shares,
          quotedNet: BigInt(q.total),
          slippageBps: r.slippageBps,
          haltTs: view.haltTs,
        },
        onStep,
      );
      return `Sold ${count} ${label} shares.`;
    });
  }

  function sendSigned(refusal: RelayRefused) {
    const deps = flowDeps();
    if (!deps) {
      setError("Connect a wallet on the right network first.");
      return;
    }
    void run(async () => {
      await sendSignedBuy(deps, refusal.signed, onStep);
      setRefused(null);
      return `Bought ${count} ${label} shares. Sent from your wallet.`;
    });
  }

  const open = refused !== null && signedOrderOpen(blockTs, refused.signed.deadline);
  const lines: [string, string][] = [
    ["Outcome", label],
    ["Average price", wadToCents(BigInt(q.avgPriceWad))],
    ["Price after (computed off-chain)", wadToCents(BigInt(q.priceAfterWad))],
    ["Fee included", formatUsdg(BigInt(q.fee))],
    [buying ? "Total cost" : "Net proceeds", formatUsdg(BigInt(q.total))],
  ];
  if (buying) lines.push(["Payout if correct", formatUsdg(r.shares)]);

  return (
    <dialog
      className="review-modal"
      ref={modal}
      onClose={onClose}
      onCancel={(e) => {
        if (running) e.preventDefault();
      }}
      aria-labelledby="live-review-title"
    >
      <div className="modal-top">
        <p className="eyebrow">Order preview / Quote at block {q.block}</p>
        <button
          type="button"
          aria-label="Close review"
          disabled={running}
          onClick={() => modal.current?.close()}
        >
          <Icon name="close" />
        </button>
      </div>
      <h2 id="live-review-title">
        {buying ? "Buy" : "Sell"} {count} shares
      </h2>
      <p>{view.question}</p>
      <dl className="quote-lines">
        {lines.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="review-risk">
        {buying ? WIN_SENTENCE : ""}
        {VOID_SENTENCE}
      </p>
      <p className="live-desk-path">{buying && relayAllowed ? RELAY_PATH : WALLET_PATH}</p>
      {step && (
        <p className="live-desk-step" role="status">
          {step.label}: {stepText(step)}
        </p>
      )}
      {error && (
        <p className="live-error" role="alert">
          {error}
        </p>
      )}
      {refused ? (
        <div className="live-desk-refusal" role="alert">
          <p>{refusalText(refused.code)}</p>
          {refused.txHash && <code className="live-mono live-hash">{refused.txHash}</code>}
          {open ? (
            <>
              <p>
                Your signed order can be sent from your wallet until{" "}
                {etTime(Number(refused.signed.deadline))}. It can fill at most once.
              </p>
              <button
                type="button"
                className="ticket-cta"
                disabled={running}
                onClick={() => sendSigned(refused)}
              >
                <span>{running ? "Working…" : "Send this signed order from your wallet"}</span>
                <Icon name="arrow" />
              </button>
            </>
          ) : (
            <p>{SIGNED_EXPIRED_TEXT}</p>
          )}
          {refused.code === "RELAY_FEE_CAP" && (
            <button
              type="button"
              className="bracket"
              disabled={running}
              onClick={() => modal.current?.close()}
            >
              <span>Try again later</span>
            </button>
          )}
        </div>
      ) : (
        <button type="button" className="ticket-cta" disabled={running} onClick={confirm}>
          {running ? "Working…" : `Confirm ${buying ? "buy" : "sell"}`}
          <Icon name="check" />
        </button>
      )}
    </dialog>
  );
}
