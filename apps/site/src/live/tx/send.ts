import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  gas,
  housePoolAbi,
  iUSDGAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  WaitForTransactionReceiptTimeoutError,
  type WalletClient,
} from "viem";
import { isPutOff } from "../chain/patience.ts";
import { walletErrorText } from "../wallet/session.ts";
import type { Gate } from "./actions.ts";

export type TxStep = {
  id: string;
  label: string;
  hash: Hex | null;
  /** "stopped": the page was left before the wallet was asked (actions.ts). */
  status:
    | "wallet"
    | "sent"
    | "confirmed"
    | "reverted"
    | "cancelled"
    | "failed"
    | "unknown"
    | "stopped";
  block: number | null;
  error: string | null;
};
export type SendDeps = {
  reader: PublicClient;
  wallet: WalletClient;
  account: Address;
  /** Asked before every request to the wallet. */
  gate: Gate;
};
export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };

export class TxError extends Error {
  constructor(
    readonly kind: "revert" | "cancelled" | "wallet" | "network",
    readonly errorName: string | null,
    message: string,
    /** Set when a transaction was sent but its outcome is not known yet. */
    readonly hash: Hex | null = null,
  ) {
    super(message);
    this.name = "TxError";
  }
}

// One fixed sentence per known contract error (spec §6.5). Copy rules apply.
export const ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  Halted: "Trading has ended for this market.",
  Expired: "The order expired before it was mined. Try again.",
  Slippage: "The price moved past your limit. Review the new quote.",
  CorporateActionVisible: "Trading is stopped for a corporate action on this token.",
  PriceOutOfBounds:
    "This order is too large for the market now: it would push a price under 0.1¢. Enter fewer shares.",
  TradeTooLarge: "This order is larger than the market allows. Enter fewer shares.",
  NotTrading: "This market is not trading.",
  BadOutcome: "That outcome does not exist in this market.",
  ZeroShares: "Enter a number of shares above zero.",
  InsufficientShares: "You do not hold enough shares for this sale.",
  WrongMarket: "The order names a different market.",
  WrongToken: "The order names a different token.",
  DepositsFrozen: "Deposits are paused until the day's traded markets are settled.",
  DepositCapReached: "This is more than the pool's cap allows. Enter a smaller amount.",
  RequestTooSmall:
    "A queued withdrawal this small is refused. Use the instant withdrawal: it has no minimum.",
  NotDepositor: "Deposits are closed. Withdrawals stay open.",
  PoolInsolvent: "The pool cannot take deposits right now.",
  InsufficientFreeCash: "The pool does not have enough free cash for this instant withdrawal.",
  ReserveCapExceeded: "The pool has reached its reserve limit.",
  InsufficientStake: "You do not have that much stake.",
  ZeroAmount: "Enter an amount above zero.",
  ZeroAddress: "The address is missing.",
  UnknownMarket: "This is not a Closari market.",
  InsufficientBalance: "Your balance is too low for this.",
  InsufficientAllowance: "The token approval is too low for this.",
  TransferFailed: "The token transfer was refused.",
  TooEarly: "This action is not available yet.",
  Reentrancy: "The transaction was refused.",
});

type AbiError = Extract<Abi[number], { type: "error" }>;

function errorsOf(...abis: Abi[]): AbiError[] {
  const seen = new Set<string>();
  const out: AbiError[] = [];
  for (const abi of abis) {
    for (const item of abi) {
      if (item.type !== "error") continue;
      const key = `${item.name}(${item.inputs.map((i) => i.type).join(",")})`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

// The union of the core ABIs' errors: a nested call can revert with another contract's error.
const ALL_ERRORS = errorsOf(
  lMSRMarketAbi,
  housePoolAbi,
  clsrStakingAbi,
  feeRouterAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  exchangeCalendarAbi,
  stockTokenAllowListAbi,
  iUSDGAbi,
);

const textFor = (name: string) => ERROR_TEXT[name] ?? `The transaction would fail (${name}).`;
const ERROR_NAMES = new Set(ALL_ERRORS.map((e) => e.name));

/**
 * A revert name from elsewhere (the API's SIMULATION_REVERTED details) as a fixed sentence: its own
 * sentence, the name when the core ABIs declare it, else one fixed sentence. Never the raw text.
 */
export function revertNameText(name: unknown): string {
  if (typeof name !== "string") return "The transaction would fail.";
  if (Object.hasOwn(ERROR_TEXT, name)) return ERROR_TEXT[name] as string;
  return ERROR_NAMES.has(name) ? textFor(name) : "The transaction would fail.";
}

function findRevert(e: unknown): ContractFunctionRevertedError | null {
  if (e instanceof ContractFunctionRevertedError) return e;
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    return r instanceof ContractFunctionRevertedError ? r : null;
  }
  return null;
}

export function decodeRevert(e: unknown): { name: string | null; text: string } {
  const r = findRevert(e);
  if (!r) return { name: null, text: "The transaction would fail." };
  const own = r.data?.errorName;
  if (own && own !== "Error" && own !== "Panic") return { name: own, text: textFor(own) };
  if (r.raw && r.raw.length >= 10) {
    try {
      const d = decodeErrorResult({ abi: ALL_ERRORS, data: r.raw });
      return { name: d.errorName, text: textFor(d.errorName) };
    } catch {
      // unknown selector: shown below
    }
  }
  const selector = r.signature ?? (r.raw ? r.raw.slice(0, 10) : null);
  if (selector) return { name: null, text: `The transaction would fail (error ${selector}).` };
  return { name: null, text: "The transaction would fail." };
}

type Coded = { code?: unknown; cause?: unknown; data?: { originalError?: { code?: unknown } } };

/** The first error in the cause chain carrying one of the codes, or null. */
function findCode(e: unknown, codes: number[]): unknown {
  let cur: unknown = e;
  for (let depth = 0; depth < 16 && typeof cur === "object" && cur !== null; depth++) {
    const x = cur as Coded;
    if (codes.includes(x.code as number)) return cur;
    if (codes.includes(x.data?.originalError?.code as number)) return cur;
    cur = x.cause;
  }
  return null;
}

export const UNKNOWN_TEXT = "Not confirmed yet. Check the transaction before trying again.";
/** A transaction with a hash that nobody has seen mined yet: it is under way, and never "failed". */
export const SENT_TEXT =
  "Sent, waiting for confirmation. Open the transaction to see whether it went through before you try again.";
export const NO_GAS_TEXT = "Not enough ETH for the network fee.";
/** How often a trade is made anew because the reads before it took too long. */
export const MAX_ROUNDS = 5;
export const SLOW_TEXT =
  "The network answers too slowly now, so this was stopped before your wallet was asked for it. Try again in a moment.";
/** The nodes gave no answer, however often they were asked. */
export const NO_ANSWER_TEXT = "The network could not be reached. Try again.";

function isInsufficientFunds(e: unknown): boolean {
  let cur: unknown = e;
  for (let depth = 0; depth < 16 && typeof cur === "object" && cur !== null; depth++) {
    const x = cur as { name?: unknown; message?: unknown; details?: unknown; cause?: unknown };
    if (x.name === "InsufficientFundsError") return true;
    for (const t of [x.message, x.details]) {
      if (typeof t === "string" && /insufficient funds/i.test(t)) return true;
    }
    cur = x.cause;
  }
  return false;
}

/**
 * Maps any failure to a TxError. `stage` picks the fallback when nothing more specific is found:
 * "prepare" for simulate/estimate, "wallet" for wallet calls, "network" for reads and waits.
 */
export function toTxError(e: unknown, stage: "prepare" | "wallet" | "network"): TxError {
  if (e instanceof TxError) return e;
  const rejected = findCode(e, [4001]);
  if (rejected) return new TxError("cancelled", null, walletErrorText({ code: 4001 }));
  if (findRevert(e)) {
    const r = decodeRevert(e);
    return new TxError("revert", r.name, r.text);
  }
  const walletCoded = findCode(e, [4100, -32002]);
  if (walletCoded) {
    return new TxError("wallet", null, walletErrorText({ code: (walletCoded as Coded).code }));
  }
  if (isInsufficientFunds(e)) return new TxError("wallet", null, NO_GAS_TEXT);
  if (stage === "prepare" && !isPutOff(e))
    return new TxError("network", null, "The transaction could not be prepared.");
  if (stage === "wallet") return new TxError("wallet", null, walletErrorText(e));
  return new TxError("network", null, NO_ANSWER_TEXT);
}

let seq = 0;
export function stepId(label: string): string {
  seq += 1;
  return `${label.toLowerCase().replace(/\s+/g, "-")}-${seq}`;
}

export function failStep(
  onStep: (s: TxStep) => void,
  base: Pick<TxStep, "id" | "label" | "hash">,
  err: TxError,
): TxError {
  onStep({
    ...base,
    status: err.kind === "cancelled" ? "cancelled" : "failed",
    block: null,
    error: err.message,
  });
  return err;
}

/** How long a wait for a receipt goes on, and the pause after an answer that says nothing about the transaction. */
export type Wait = { forMs: number; pauseMs: number };
const WAIT: Wait = { forMs: 180_000, pauseMs: 2_000 };

/**
 * The receipt, however often the nodes refuse to answer in between: a public node limits its rate, and one of Base's answers a
 * hash that it does not know yet with an error (unit/two-nodes.test.ts). Such an answer says nothing about the transaction,
 * so the wait goes on until its time is over.
 */
async function receiptOf(
  reader: Pick<PublicClient, "waitForTransactionReceipt">,
  hash: Hex,
  { forMs, pauseMs }: Wait,
): Promise<TransactionReceipt> {
  const end = Date.now() + forMs;
  for (;;) {
    try {
      return await reader.waitForTransactionReceipt({
        hash,
        timeout: Math.max(1, end - Date.now()),
      });
    } catch (e) {
      if (e instanceof WaitForTransactionReceiptTimeoutError || Date.now() + pauseMs >= end)
        throw e;
      await new Promise((r) => setTimeout(r, pauseMs));
    }
  }
}

/** How often a transaction is asked for after the wait for it is over. */
const FOLLOW_MS = 15_000;
export const REPLACED_TEXT = "Another transaction from this account took its place.";

/**
 * Goes on asking about a transaction whose wait ended without an answer, until `settle` can say what became of it, or its
 * account has used its nonce for another one. The row in the list stays until then; a reload of the page ends this.
 */
async function follow(
  reader: PublicClient,
  hash: Hex,
  settle: (receipt: TransactionReceipt) => Promise<unknown>,
  onReplaced: () => void,
  everyMs: number,
): Promise<void> {
  let own: { from: Address; nonce: number } | undefined;
  // Two nodes can answer, and one can be behind: only a second look says that the place is taken.
  let taken = 0;
  for (;;) {
    await new Promise((r) => setTimeout(r, everyMs));
    try {
      await settle(await reader.getTransactionReceipt({ hash }));
      return;
    } catch (e) {
      // Decided, and not in its favour. With a hash it is still open: the receipt could not be checked.
      if (e instanceof TxError && e.hash === null) return;
    }
    try {
      const { from, nonce } = own ?? (await reader.getTransaction({ hash }));
      own = { from, nonce };
      const used = await reader.getTransactionCount({ address: from, blockTag: "latest" });
      taken = used > nonce ? taken + 1 : 0;
      if (taken < 2) continue;
      onReplaced();
      return;
    } catch {
      // not known there, or no answer: asked again
    }
  }
}

/**
 * Waits on the site's own RPC. A reverted receipt, one sent to another contract than `to`, or one
 * `verify` rejects, throws. A wait that times out or loses the network is "unknown", never "failed":
 * the transaction may still be mined, and `onStep` hears of it when it is.
 */
export async function waitForHash(
  d: Pick<SendDeps, "reader">,
  hash: Hex,
  label: string,
  onStep: (s: TxStep) => void,
  opts: {
    id?: string;
    to?: Address;
    verify?: (receipt: TransactionReceipt) => Promise<void>;
    wait?: Wait;
    followMs?: number;
  } = {},
): Promise<TransactionReceipt> {
  const base = { id: opts.id ?? stepId(label), label, hash };
  onStep({ ...base, status: "sent", block: null, error: null });
  const settle = (receipt: TransactionReceipt) => settleReceipt(receipt, base, onStep, opts);
  const goOn = () =>
    void follow(
      d.reader,
      hash,
      settle,
      () => onStep({ ...base, status: "failed", block: null, error: REPLACED_TEXT }),
      opts.followMs ?? FOLLOW_MS,
    );
  let receipt: TransactionReceipt;
  try {
    receipt = await receiptOf(d.reader, hash, opts.wait ?? WAIT);
  } catch {
    onStep({ ...base, status: "unknown", block: null, error: SENT_TEXT });
    goOn();
    throw new TxError("network", null, SENT_TEXT, hash);
  }
  try {
    return await settle(receipt);
  } catch (e) {
    if (e instanceof TxError && e.hash !== null) goOn();
    throw e;
  }
}

/** What the receipt says, for the row and the caller. A TxError with a hash: it could not be checked, and is still open. */
async function settleReceipt(
  receipt: TransactionReceipt,
  base: Pick<TxStep, "id" | "label"> & { hash: Hex },
  onStep: (s: TxStep) => void,
  opts: { to?: Address; verify?: (receipt: TransactionReceipt) => Promise<void> },
): Promise<TransactionReceipt> {
  const { hash } = base;
  const block = Number(receipt.blockNumber);
  if (receipt.status !== "success") {
    const text = "The transaction reverted on chain.";
    onStep({ ...base, status: "reverted", block, error: text });
    throw new TxError("revert", null, text);
  }
  if (opts.to !== undefined && receipt.to?.toLowerCase() !== opts.to.toLowerCase()) {
    throw failStep(
      onStep,
      base,
      new TxError("revert", null, "The transaction was not sent to this market."),
    );
  }
  if (opts.verify) {
    try {
      await opts.verify(receipt);
    } catch (e) {
      const err =
        e instanceof TxError
          ? e
          : new TxError("network", null, "The transaction could not be checked.", hash);
      if (err.hash !== null) {
        onStep({ ...base, status: "unknown", block, error: UNKNOWN_TEXT });
        throw err;
      }
      throw failStep(onStep, base, err);
    }
  }
  onStep({ ...base, status: "confirmed", block, error: null });
  return receipt;
}

/**
 * simulate → estimate → write with the gas margin → wait on the site's RPC (spec §6.5). `renew` is asked last before the
 * wallet opens: a call that has become old comes back made anew, and is simulated again; null keeps it.
 */
export async function sendCall(
  d: SendDeps,
  call: Call,
  label: string,
  onStep: (s: TxStep) => void,
  renew?: () => Promise<Call | null>,
): Promise<TransactionReceipt> {
  const base = { id: stepId(label), label, hash: null };
  const prepare = async (c: Call) => {
    const req = {
      address: c.address,
      abi: c.abi,
      functionName: c.functionName,
      args: c.args,
    } as const;
    d.gate.check();
    try {
      await d.reader.simulateContract({ account: d.account, ...req } as never);
      const estimate = await d.reader.estimateContractGas({ account: d.account, ...req } as never);
      return { req, estimate };
    } catch (e) {
      throw failStep(onStep, base, toTxError(e, "prepare"));
    }
  };
  let { req, estimate } = await prepare(call);
  let rounds = 0;
  for (let c = await renew?.(); c; c = await renew?.()) {
    if (++rounds > MAX_ROUNDS)
      throw failStep(onStep, base, new TxError("network", null, SLOW_TEXT));
    ({ req, estimate } = await prepare(c));
  }
  d.gate.ask();
  onStep({ ...base, status: "wallet", block: null, error: null });
  let hash: Hex;
  try {
    hash = await d.wallet.writeContract({
      ...req,
      gas: gas.gasLimit(estimate),
      account: d.account,
      chain: d.wallet.chain,
    } as never);
  } catch (e) {
    d.gate.decided();
    throw failStep(onStep, base, toTxError(e, "wallet"));
  }
  const receipt = await waitForHash(d, hash, label, onStep, { id: base.id });
  d.gate.decided();
  return receipt;
}
