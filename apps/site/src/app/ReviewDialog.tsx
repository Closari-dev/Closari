import { poolCopy } from "@closari/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Hex } from "viem";
import type { Quote } from "../live/api/types.ts";
import {
  afterError,
  buyInput,
  type FillProof,
  fillToProve,
  INTENT_POLL_LIMIT_MS,
  INTENT_POLL_MS,
  type IntentAnswer,
  intentAnswer,
  maybeSubmitted,
  NODE_BUSY,
  PAST_LIMIT,
  pastLimit,
  priceAfter,
  quoteRequest,
  refusalText,
  relayPathText,
  reviewLimit,
  type SignedBuy,
  type SignedState,
  sellInput,
  signedHash,
  signedNext,
  signedPolls,
  signedText,
  tieText,
  tooSmallToRelay,
} from "../live/desk.ts";
import { etTime, formatShares, formatUsdg, isTxHash, wadToCents } from "../live/format.ts";
import { requireAllowed } from "../live/geo.ts";
import type { MarketView } from "../live/markets.ts";
import { moveWarning } from "../live/size.ts";
import type { Action } from "../live/tx/actions.ts";
import { buy, type FlowDeps, proveRelayFill, sell, sendSignedBuy } from "../live/tx/flows.ts";
import { DEADLINE_SECONDS } from "../live/tx/order.ts";
import { SENT_TEXT, type TxStep } from "../live/tx/send.ts";
import { Icon } from "../shared.jsx";
import { OTHER_VOIDS, TIE_PAST, TIE_RULE, VOID_PAYS } from "../voids.js";
import { useLive } from "./context.ts";
import type { Review } from "./LiveTicket.tsx";

// Verbatim from the paper review in Terminal.jsx.
const WIN_SENTENCE = "A winning share pays 1 USDC. A losing share pays 0. ";

const WALLET_PATH =
  "Sent from your wallet, which shows its estimate of the network fee before you confirm.";
const FALLBACK_PATH =
  "Send from your wallet. It shows its estimate of the network fee before you confirm.";

const SMART_WALLET =
  "This account has code of its own (a smart wallet), and USDC may refuse its signature. The order goes from your wallet as a normal transaction instead.";

/** An order under review together with the market as it was when the review opened. */
export type ReviewItem = { r: Review; view: MarketView };

type Phase =
  | { kind: "idle" }
  // A direct send was broadcast and its outcome is not known: never the same order again.
  | { kind: "unknown"; hash: Hex }
  // A signed order the relay refused or failed, or that the wallet broadcast without a known outcome.
  | {
      kind: "signed";
      signed: SignedBuy;
      source: "relay" | "wallet";
      code: string;
      details?: Record<string, unknown>;
      hash: Hex | null;
    };

const IDLE: Phase = { kind: "idle" };

function stepText(s: TxStep): string {
  switch (s.status) {
    case "wallet":
      return s.error ? `waiting for the wallet. ${s.error}` : "waiting for the wallet";
    case "sent":
      return "sent, waiting for confirmation";
    case "confirmed":
      return s.block !== null ? `confirmed in block ${s.block}` : "done";
    case "cancelled":
      return "cancelled in the wallet";
    case "unknown":
      return s.hash ? "sent, waiting for confirmation" : "not confirmed yet";
    default:
      return s.error ?? s.status;
  }
}

function TxHash({ hash, explorerUrl }: { hash: Hex; explorerUrl: string | null }) {
  // The relay hash comes from the API: only a well-formed hash becomes a link.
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

export default function ReviewDialog({
  item,
  blockTs,
  onClose,
  onFilled,
  onRefresh,
  onStale,
}: {
  item: ReviewItem | null;
  /** Latest block time (protocol time); null until read. */
  blockTs: number | null;
  onClose(): void;
  /** A fill landed; the text is the ticket notice. */
  onFilled(text: string): void;
  /** Positions may have changed (an order was used): reload account data. */
  onRefresh(): void;
  /** Fetch a new quote. */
  onStale(): void;
}) {
  const live = useLive();
  const { api, cfg, contracts, startAction, geo, patient, pushStep, reader, status, wallet } = live;
  const modal = useRef<HTMLDialogElement | null>(null);
  /** This review's action; null when it has none, also after the review was closed over it. */
  const mine = useRef<Action | null>(null);
  const [running, setRunning] = useState(false);
  const [step, setStep] = useState<TxStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>(IDLE);
  // Answers are kept with their intent id: only the current phase's intent may decide it.
  const [answer, setAnswer] = useState<IntentAnswer | null>(null);
  // The phase whose polling budget ran out (identity, so a new phase starts fresh).
  const [spent, setSpent] = useState<Phase | null>(null);
  // The site's own receipt check of a relay order the API reports mined (B7, §6.4): per phase and hash.
  const [proof, setProof] = useState<{ phase: Phase; hash: Hex; result: FillProof } | null>(null);
  const proofStarted = useRef<{ phase: Phase; hash: Hex } | null>(null);
  // The quote asked for when this review opened; null when it did not come.
  // Bumped when the order found the price past the limit: the review then shows the new one.
  const [requote, setRequote] = useState(0);
  const [fresh, setFresh] = useState<{ item: ReviewItem; q: Quote | null } | null>(null);
  // The flow asks the same again before it sends (flows.ts); this is for the line that says how the order goes.
  const [hasCode, setHasCode] = useState(false);
  const account = wallet?.status === "connected" ? wallet.account : null;
  useEffect(() => {
    setHasCode(false);
    if (!account || !item) return;
    let alive = true;
    reader.getCode({ address: account }).then(
      (code) => alive && setHasCode(code !== undefined && code !== "0x"),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [reader, account, item]);
  const relayOn = !!status?.relay.enabled && !status.relay.paused && !hasCode;

  // A new review starts clean; closing (item null) also stops any intent polling below.
  useEffect(() => {
    setStep(null);
    setError(null);
    setPhase(IDLE);
    setAnswer(null);
    setSpent(null);
    setProof(null);
    setRunning(false);
    proofStarted.current = null;
    const el = modal.current;
    if (!el) return;
    if (item && !el.open) el.showModal();
    else if (!item && el.open) el.close();
  }, [item]);
  // An action that has not asked the wallet yet ends with its review; one that has goes on without it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `item` is the review
  useEffect(
    () => () => {
      mine.current?.leave();
      mine.current = null;
    },
    [item],
  );

  // The prices of this moment, for the numbers on the review. The limit stays the ticket's, and the order asks the chain
  // for the price once more, so nothing waits for this.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per review, and when the order was refused for its price
  useEffect(() => {
    if (!item) return;
    let alive = true;
    const { r, view } = item;
    const account = wallet.status === "connected" ? wallet.account : null;
    const show = (q: Quote | null) => {
      if (alive && !mine.current) setFresh({ item, q });
    };
    api.quote(view.address, quoteRequest({ ...r, account })).then(
      (a) => show(a.data),
      () => show(null),
    );
    return () => {
      alive = false;
    };
  }, [item, api, requote]);

  const known = phase.kind === "signed" ? intentAnswer(answer, phase.signed.intentId) : null;
  const toProve =
    phase.kind === "signed" && known
      ? fillToProve({ source: phase.source, code: phase.code, status: known.status })
      : null;
  const proofResult: FillProof =
    proof !== null && proof.phase === phase && proof.hash === toProve ? proof.result : "pending";
  const signedState: SignedState | null =
    phase.kind === "signed" && known
      ? signedNext({
          source: phase.source,
          code: phase.code,
          status: known.status,
          apiFailed: known.apiFailed,
          timedOut: spent === phase,
          blockTs,
          deadline: phase.signed.deadline,
          proof: proofResult,
        })
      : null;
  const stateRef = useRef(signedState);
  stateRef.current = signedState;

  // Ask the API what became of a signed order: every 3 s for up to 60 s while it is undecided.
  useEffect(() => {
    if (phase.kind !== "signed") return;
    const current = phase;
    const id = phase.signed.intentId;
    let alive = true;
    let ticks = 0;
    setAnswer(null);
    const read = () => {
      api.intent(id).then(
        (r) => {
          if (alive) setAnswer({ intentId: id, status: r.data, failed: false });
        },
        () => {
          // A failed read keeps the last good answer for this intent.
          if (alive) {
            setAnswer((a) =>
              a && a.intentId === id
                ? { ...a, failed: true }
                : { intentId: id, status: null, failed: true },
            );
          }
        },
      );
    };
    read();
    const timer = setInterval(() => {
      ticks += 1;
      if (ticks * INTENT_POLL_MS > INTENT_POLL_LIMIT_MS) {
        clearInterval(timer);
        if (alive) setSpent(current);
      } else if (stateRef.current === null || signedPolls(stateRef.current)) read();
    }, INTENT_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [phase, api]);

  // "mined" from the API starts the receipt check on the site's RPC; until it passes the order shows
  // as waiting, and a failed check shows it as unknown (never resent).
  useEffect(() => {
    if (phase.kind !== "signed" || toProve === null || !contracts) return;
    const started = proofStarted.current;
    if (started && started.phase === phase && started.hash === toProve) return;
    const current = phase;
    const hash = toProve;
    proofStarted.current = { phase: current, hash };
    setProof({ phase: current, hash, result: "pending" });
    const report = (s: TxStep) => {
      pushStep(s);
      setStep(s);
    };
    void proveRelayFill({ reader: patient, contracts }, current.signed, hash, report).then(
      (result) =>
        setProof((p) => (p && p.phase === current && p.hash === hash ? { ...p, result } : p)),
    );
  }, [phase, toProve, contracts, patient, pushStep]);

  // What became of a signed order is known: another action may start.
  const relayed = useRef<Action | null>(null);
  useEffect(() => {
    if (signedState === null || signedPolls(signedState) || signedState === "unknown") return;
    relayed.current?.end();
    relayed.current = null;
  }, [signedState]);

  // Terminal answers act once per signed phase.
  const acted = useRef<Phase | null>(null);
  const count = item ? formatShares(item.r.shares) : "";
  const label = item ? (item.view.labels[item.r.outcome] ?? `Outcome ${item.r.outcome + 1}`) : "";
  useEffect(() => {
    if (acted.current === phase) return;
    if (signedState === "filled") {
      acted.current = phase;
      onFilled(`Bought ${count} ${label} shares. Sent by the Closari relayer.`);
    } else if (signedState === "used") {
      acted.current = phase;
      onRefresh();
    }
  }, [signedState, phase, count, label, onFilled, onRefresh]);

  if (!item) {
    return (
      <dialog className="review-modal" ref={modal} onClose={onClose} aria-label="Order review" />
    );
  }
  const { r, view } = item;
  const buying = r.side === "buy";
  const now = fresh?.item === item ? fresh : null;
  const q = now?.q ?? r.quote;
  const late = now !== null && now.q === null;
  const limit = reviewLimit(r.side, r);
  const least = relayOn ? tooSmallToRelay(q.gross, status?.relay) : null;
  const relayAllowed = relayOn && least === null;
  const after = priceAfter(q);
  const priced = q.pricesWad[r.outcome];
  const before = typeof priced === "string" ? BigInt(priced) : view.pricesWad[r.outcome];
  const opening = view.openingWad[r.outcome];
  const warning = moveWarning({ side: r.side, before, after, average: BigInt(q.avgPriceWad) });

  async function run(
    verb: string,
    work: (d: FlowDeps, onStep: (s: TxStep) => void) => Promise<string>,
    signed: SignedBuy | null,
  ) {
    const started = startAction(verb);
    if (typeof started === "string") {
      setError(started);
      return;
    }
    const { deps, action } = started;
    const isMine = () => mine.current === action;
    const onStep = (s: TxStep) => {
      pushStep(s);
      if (isMine()) setStep(s);
    };
    mine.current = action;
    setRunning(true);
    setError(null);
    let isOpen = false;
    try {
      const text = await work(deps, onStep);
      if (isMine()) onFilled(text);
      else onRefresh();
    } catch (e) {
      const next = afterError(e);
      // The relay may still send it: nothing else until that is known, or its time is over.
      isOpen = next.kind === "signed" && maybeSubmitted(next.refusal.code);
      // The review was closed over it. The list of transactions has the rest.
      if (!isMine()) return;
      if (next.kind === "signed") {
        const x = next.refusal;
        setPhase({
          kind: "signed",
          signed: x.signed,
          source: "relay",
          code: x.code,
          details: x.details,
          hash: x.txHash,
        });
      } else if (next.kind === "unknown") {
        setPhase(
          signed
            ? { kind: "signed", signed, source: "wallet", code: "", hash: next.hash }
            : { kind: "unknown", hash: next.hash },
        );
      } else {
        setError(next.text);
        if (next.requote) {
          setRequote((n) => n + 1);
          onStale();
        }
      }
    } finally {
      if (isOpen) action.endLater(DEADLINE_SECONDS * 1_000);
      else action.end();
      if (isMine()) {
        mine.current = null;
        setRunning(false);
        relayed.current = isOpen ? action : null;
      }
    }
  }

  function confirm() {
    void run(
      buying ? "Buy shares" : "Sell shares",
      async (deps, onStep) => {
        if (buying) {
          // The ticket gated on the region; check again at the action (defence in depth).
          requireAllowed(geo, "buy");
          // r.outcome is the on-chain index the ticket picked (ABOVE 1 = Yes, RANGE by bucket).
          const res = await buy(deps, buyInput(view, r, relayAllowed), onStep);
          const path =
            res.path === "relay" ? "Sent by the Closari relayer." : "Sent from your wallet.";
          return `Bought ${count} ${label} shares. ${path}`;
        }
        await sell(deps, sellInput(view, r), onStep);
        return `Sold ${count} ${label} shares.`;
      },
      null,
    );
  }

  function sendSigned(signed: SignedBuy) {
    void run(
      "Buy shares",
      async (deps, onStep) => {
        requireAllowed(geo, "buy");
        await sendSignedBuy(deps, signed, onStep);
        return `Bought ${count} ${label} shares. Sent from your wallet.`;
      },
      signed,
    );
  }

  const close = () => modal.current?.close();
  // Until the wallet is asked the review can be closed, which stops the order.
  const isAsked = running && !!live.action?.isAsked;
  const newQuote = () => {
    onStale();
    close();
  };
  const lines: [string, string][] = [
    ["Outcome", label],
    ["Average price", wadToCents(BigInt(q.avgPriceWad))],
    ["Price now", wadToCents(before ?? 0n)],
    ["Price after (computed off-chain)", after === null ? "—" : wadToCents(after)],
    ["Fee included", formatUsdg(BigInt(q.fee))],
    [buying ? "Total cost" : "Net proceeds", formatUsdg(BigInt(q.total))],
    [buying ? "Most you pay at your limit" : "Least you get at your limit", formatUsdg(limit)],
  ];
  if (buying) lines.push(["Payout if correct", formatUsdg(r.shares)]);
  const path =
    phase.kind === "signed"
      ? FALLBACK_PATH
      : buying && relayAllowed && phase.kind === "idle"
        ? relayPathText(status?.usdg.mode ?? null)
        : buying && hasCode
          ? `${SMART_WALLET} ${WALLET_PATH}`
          : buying && least !== null
            ? `Orders under ${formatUsdg(least)} are too small to be gas-free. ${WALLET_PATH}`
            : WALLET_PATH;

  const endButtons = (
    <div className="live-desk-actions">
      <button type="button" className="bracket" onClick={newQuote}>
        <span>Review a new quote</span>
      </button>
      <button type="button" className="bracket" onClick={close}>
        <span>Close</span>
      </button>
    </div>
  );

  let body: ReactNode;
  if (phase.kind === "unknown") {
    body = (
      <div className="live-desk-refusal" role="alert">
        <p>{SENT_TEXT}</p>
        <TxHash hash={phase.hash} explorerUrl={cfg.explorerUrl} />
        {endButtons}
      </div>
    );
  } else if (phase.kind === "signed" && signedState !== null) {
    const hash = signedHash(phase.source, known?.status ?? null, phase.hash);
    body = (
      <div className="live-desk-refusal" role="alert">
        {phase.source === "relay" && <p>{refusalText(phase.code, phase.details)}</p>}
        <p className="live-desk-signed">{signedText(signedState)}</p>
        {hash && <TxHash hash={hash} explorerUrl={cfg.explorerUrl} />}
        {signedState === "offer" && (
          <>
            <p className="live-desk-signed">Valid until {etTime(Number(phase.signed.deadline))}.</p>
            <button
              type="button"
              className="ticket-cta"
              disabled={running}
              onClick={() => sendSigned(phase.signed)}
            >
              <span>{running ? "Working…" : "Send this signed order from your wallet"}</span>
              <Icon name="arrow" />
            </button>
            {phase.code === "RELAY_FEE_CAP" && (
              <button type="button" className="bracket" disabled={running} onClick={close}>
                <span>Try again later</span>
              </button>
            )}
          </>
        )}
        {(signedState === "expired" ||
          signedState === "late" ||
          signedState === "reverted" ||
          signedState === "unknown" ||
          signedState === "used") &&
          endButtons}
        {(signedState === "checking" || signedState === "waiting") && (
          <button type="button" className="bracket" onClick={close}>
            <span>Close</span>
          </button>
        )}
      </div>
    );
  } else if (!running && pastLimit(r.side, BigInt(q.total), limit)) {
    body = (
      <div className="live-desk-refusal" role="alert">
        <p>{PAST_LIMIT}</p>
        {endButtons}
      </div>
    );
  } else {
    body = (
      <button type="button" className="ticket-cta" disabled={running} onClick={confirm}>
        {running ? "Working…" : `Confirm ${buying ? "buy" : "sell"}`}
        <Icon name="check" />
      </button>
    );
  }

  return (
    <dialog
      className="review-modal"
      ref={modal}
      onClose={onClose}
      onCancel={(e) => {
        if (isAsked) e.preventDefault();
      }}
      aria-labelledby="live-review-title"
    >
      <div className="modal-top">
        <p className="eyebrow">
          Order preview / Quote at block {q.block}
          {late ? ", a little old" : ""}
        </p>
        <button type="button" aria-label="Close review" disabled={isAsked} onClick={close}>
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
      {warning && <p className="live-desk-move">{warning}</p>}
      <p className="review-risk">
        {buying ? WIN_SENTENCE : ""}
        {view.kind === "ABOVE" ? TIE_RULE : VOID_PAYS}
        {view.level === 0 && ` ${TIE_PAST}`}
      </p>
      {buying && opening !== undefined && (
        <p className="live-desk-tie">
          {tieText({ shares: r.shares, averageWad: BigInt(q.avgPriceWad), openingWad: opening })}
        </p>
      )}
      {view.kind === "ABOVE" && <p className="review-risk">{OTHER_VOIDS}</p>}
      <p className="live-desk-path">{path}</p>
      {step && (
        <p className="live-desk-step" role="status">
          {step.label}: {stepText(live.steps?.find((s) => s.id === step.id) ?? step)}
        </p>
      )}
      {running && live.isPutOff && (
        <p className="live-ok" role="status">
          {NODE_BUSY}
        </p>
      )}
      {error && (
        <p className="live-error" role="alert">
          {error}
        </p>
      )}
      <p className="live-review-status">{poolCopy.CONTRACT_REVIEW}</p>
      {body}
    </dialog>
  );
}
