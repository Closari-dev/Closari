import { clsrStakingAbi, feeRouterAbi, housePoolAbi, iUSDGAbi, lMSRMarketAbi } from "@closari/core";
import {
  type Abi,
  type Address,
  decodeEventLog,
  type Hex,
  parseEventLogs,
  parseSignature,
  type TransactionReceipt,
} from "viem";
import { type ApiClient, ApiError } from "../api/client.ts";
import type { BuildResponse } from "../api/types.ts";
import { type Contracts, withMarketFacts } from "../chain/discover.ts";
import { compareShown, DIFFERS, type ReadSettings, type Shown, UNREAD } from "../chain/settings.ts";
import type { LiveConfig } from "../config.ts";
import { previewInstant } from "../lp.ts";
import { depositRefusal, entryOf, NOT_ACCEPTED, readPoolState } from "../pool-state.ts";
import { STAKING_CLOSED } from "../staking.ts";
import {
  checkBuild,
  checkQuoteBound,
  GuardError,
  type Intent,
  intentFromApi,
  type Order,
  type Signable,
} from "./guard.ts";
import {
  deadlineFor,
  maxTotalFor,
  minNetFor,
  minOut,
  SLIPPAGE_MAX_BPS,
  SLIPPAGE_MIN_BPS,
} from "./order.ts";
import {
  type Call,
  failStep,
  MAX_ROUNDS,
  type SendDeps,
  SLOW_TEXT,
  sendCall,
  stepId,
  TxError,
  type TxStep,
  toTxError,
  UNKNOWN_TEXT,
  waitForHash,
} from "./send.ts";

export type FlowDeps = SendDeps & {
  api: ApiClient;
  contracts: Contracts;
  cfg: LiveConfig;
  isMarket: (m: Address) => Promise<boolean>;
  /** A market's own settings on the chain. */
  settings: ReadSettings;
};
export type BuyInput = {
  market: Address;
  /** The market as the review shows it. */
  shown: Shown;
  outcome: number;
  shares: bigint;
  quotedTotal: bigint;
  slippageBps: number;
  haltTs: number;
  relayAllowed: boolean;
};
export type SellInput = {
  market: Address;
  shown: Shown;
  outcome: number;
  shares: bigint;
  quotedNet: bigint;
  slippageBps: number;
  haltTs: number;
};
type OnStep = (s: TxStep) => void;

// USDC's EIP-712 domain separator: not in iUSDGAbi, so a one-function local ABI.
const domainSeparatorAbi = [
  {
    type: "function",
    name: "DOMAIN_SEPARATOR",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
] as const;

// Minimal ERC-20 surface for exact approvals of USDC and CLSR (no core ABI covers CLSR).
const erc20Abi = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

const FALLBACK = new Set([
  "RELAY_DISABLED",
  "RELAY_ACCOUNT_CAP",
  "RELAY_CONNECTION_CAP",
  "RELAY_ORDER_TOO_SMALL",
  "RELAY_GLOBAL_CAP",
  "USDG_MODE_CHANGED",
  "RELAY_OWNER_CONTRACT",
  "RELAY_GAS_LIMIT",
  "RELAY_FEE_CAP",
]);

async function send(d: FlowDeps, call: Call, label: string, onStep: OnStep): Promise<Hex> {
  return (await sendCall(d, call, label, onStep)).transactionHash;
}

/** Returns the factory's answer (always true: false throws), for GuardFacts.isMarket. */
async function requireMarket(d: FlowDeps, market: Address): Promise<boolean> {
  const known = await d.isMarket(market);
  if (known !== true) throw new GuardError("market.known", "This is not a Closari market.");
  return known;
}

/** requireMarket, and the market is the one on the screen. The desk read the settings when the market was opened, so
 *  nothing is waited for here. Without an answer from the chain nothing is bought, but a holder can still sell. */
async function requireShown(
  d: FlowDeps,
  i: BuyInput | SellInput,
  side: "buy" | "sell",
): Promise<boolean> {
  const read = d.settings(i.market).catch(() => null);
  const known = await requireMarket(d, i.market);
  const chain = await read;
  const check = chain === null ? "unread" : compareShown(i.shown, chain);
  if (check === "differs") throw new GuardError("market.shown", DIFFERS);
  if (check === "unread" && side === "buy") throw new GuardError("market.unread", UNREAD);
  return known;
}

/** The UI clamps slippage on input; an out-of-range value reaching a flow is a bug, never clamped here. */
function requireSlippage(bps: number): number {
  if (!Number.isInteger(bps) || bps < SLIPPAGE_MIN_BPS || bps > SLIPPAGE_MAX_BPS) {
    throw new RangeError("slippage out of range");
  }
  return bps;
}

async function latest(d: FlowDeps): Promise<{ number: bigint; ts: number }> {
  const b = await d.reader.getBlock({ blockTag: "latest" });
  return { number: b.number as bigint, ts: Number(b.timestamp) };
}

/** Chain time only: the latest block timestamp. */
function deadlineAt(blockTs: number, haltTs: number): bigint {
  try {
    return deadlineFor(blockTs, haltTs);
  } catch {
    throw new GuardError("intent.deadline", "Trading has ended for this market.");
  }
}

function approveLabel(d: FlowDeps, token: Address): string {
  const t = token.toLowerCase();
  if (t === d.contracts.usdg.toLowerCase()) return "Approve USDC";
  if (t === d.contracts.clsr?.toLowerCase()) return "Approve CLSR";
  return "Approve";
}

/** Sends an exact approve(spender, amount) only when the allowance is short. Never an unlimited one.
 *  True when an approval was sent (time passed in the wallet: callers re-read chain time). */
export async function ensureAllowance(
  d: FlowDeps,
  token: Address,
  spender: Address,
  amount: bigint,
  onStep: OnStep,
): Promise<boolean> {
  const allowance = await d.reader.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [d.account, spender],
  });
  if (allowance >= amount) return false;
  await sendCall(
    d,
    { address: token, abi: erc20Abi as Abi, functionName: "approve", args: [spender, amount] },
    approveLabel(d, token),
    onStep,
  );
  return true;
}

/** An order the user signed, with what is needed to send it from the wallet (B39). */
export type SignedBuy = {
  mode: "eip3009" | "permit2";
  intent: Intent;
  intentId: Hex;
  signature: Hex;
  deadline: bigint;
  permit: {
    permitted: { token: Address; amount: bigint };
    nonce: bigint;
    deadline: bigint;
  } | null;
};

/**
 * The relay refused or failed an order the user already signed. The site never sends a separate
 * direct buy for it (B39); the UI may offer sendSignedBuy until `signed.deadline`.
 */
export class RelayRefused extends Error {
  constructor(
    readonly signed: SignedBuy,
    readonly code: string,
    readonly txHash: Hex | null,
    /** The API's details of the refusal. */
    readonly details?: Record<string, unknown>,
  ) {
    super(
      "The relay did not confirm this signed order. You can send it from your wallet until it expires.",
    );
    this.name = "RelayRefused";
  }
}

const NOT_FILLED = "The relay's transaction does not show this order filled.";
// Relay answers after which the API may still have submitted: shown as unknown, not failed.
const MAYBE_SUBMITTED = new Set(["NETWORK", "TIMEOUT", "BAD_RESPONSE", "INTERNAL", "UPSTREAM_RPC"]);

const sameAddr = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The receipt must hold the market's Trade log for this owner's buy; for EIP-3009 the nonce must be used. */
function proveFill(d: Pick<FlowDeps, "reader" | "contracts">, signed: SignedBuy) {
  return async (receipt: TransactionReceipt): Promise<void> => {
    const t = signed.intent;
    const traded = receipt.logs.some((log) => {
      if (!sameAddr(log.address, t.market)) return false;
      try {
        const ev = decodeEventLog({
          abi: lMSRMarketAbi,
          eventName: "Trade",
          data: log.data,
          topics: log.topics,
        });
        return (
          sameAddr(ev.args.owner, t.owner) &&
          ev.args.isBuy &&
          ev.args.outcome === t.outcome &&
          ev.args.shares === t.shares
        );
      } catch {
        return false;
      }
    });
    if (!traded) throw new TxError("revert", null, NOT_FILLED);
    if (signed.mode === "eip3009") {
      const used = await d.reader.readContract({
        address: d.contracts.usdg,
        abi: iUSDGAbi,
        functionName: "authorizationState",
        args: [t.owner, signed.intentId],
        blockNumber: receipt.blockNumber,
      });
      if (used !== true) throw new TxError("revert", null, NOT_FILLED);
    }
  };
}

function signedFrom(b: BuildResponse, s: Signable, signature: Hex): SignedBuy {
  const intent = intentFromApi(b.intent);
  let permit: SignedBuy["permit"] = null;
  if (b.mode === "permit2") {
    const m = s.message as {
      permitted: { token: Address; amount: bigint };
      nonce: bigint;
      deadline: bigint;
    };
    permit = {
      permitted: { token: m.permitted.token, amount: m.permitted.amount },
      nonce: m.nonce,
      deadline: m.deadline,
    };
  }
  return {
    mode: b.mode as SignedBuy["mode"],
    intent,
    intentId: b.intentId.toLowerCase() as Hex,
    signature,
    deadline: intent.deadline,
    permit,
  };
}

/** What the wallet is asked to sign for a trade is at most this old: every read before it can have waited for a node. */
export const FRESH_MS = 10_000;

type Built = { b: BuildResponse; order: Order; isFresh: () => boolean };

async function relayBuy(
  d: FlowDeps,
  first: Built,
  isMarket: boolean,
  /** Price, halt and deadline read again, and the order built again with them. */
  rebuild: (mode: "auto" | "permit2") => Promise<Built>,
  onStep: OnStep,
): Promise<{ path: "relay"; hash: Hex }> {
  const usdgDomainSeparator = await d.reader.readContract({
    address: d.contracts.usdg,
    abi: domainSeparatorAbi,
    functionName: "DOMAIN_SEPARATOR",
  });
  const facts = await withMarketFacts(d.reader, d.contracts, first.order.market);
  const guardFacts = {
    chainId: d.cfg.chainId,
    usdg: d.contracts.usdg,
    usdgDomainSeparator,
    permit2: facts.permit2,
    witnessTypeString: facts.witnessTypeString,
    isMarket,
  };
  let built = first;
  let typed: Signable;
  let hasAllowance = false;
  let rounds = 0;
  // The approval takes wallet time, a read can wait for a node, and the signed deadline is fixed in the typed data: nothing
  // is signed yet, so an order that has become old is built again, from the price and the block time of then.
  for (;;) {
    const { b, order } = built;
    const signable = checkBuild(order, b, guardFacts);
    if (signable === null) throw new GuardError("typed.present", "The order has nothing to sign.");
    typed = signable;
    let approved = false;
    if (b.mode === "permit2" && !hasAllowance) {
      const { usdg } = d.contracts;
      const most = BigInt(b.intent.maxTotal);
      approved = await ensureAllowance(d, usdg, facts.permit2 as Address, most, onStep);
      hasAllowance = true;
    }
    if (!approved && built.isFresh()) break;
    d.gate.check();
    // The round after an approval is no sign of a slow network.
    if (!approved && ++rounds > MAX_ROUNDS) throw new TxError("network", null, SLOW_TEXT);
    built = await rebuild(b.mode === "permit2" ? "permit2" : "auto");
  }
  const { b, order } = built;
  // From here to the relay's answer the action is not cut off: whoever has signed has decided.
  d.gate.ask();
  const base = { id: stepId("Sign the order"), label: "Sign the order", hash: null };
  onStep({ ...base, status: "wallet", block: null, error: null });
  let signature: Hex;
  try {
    // Exactly the object checkBuild checked.
    signature = await d.wallet.signTypedData({ account: d.account, ...typed } as never);
  } catch (e) {
    d.gate.decided();
    throw failStep(onStep, base, toTxError(e, "wallet"));
  }
  const signed = signedFrom(b, typed, signature);
  onStep({ ...base, status: "confirmed", block: null, error: null });

  // From here on a signature exists: never a separate direct buy (B39). Every refusal or failure
  // throws RelayRefused so the UI can offer sendSignedBuy; the single-use nonce allows one fill.
  const relay = { id: stepId("Relay the order"), label: "Relay the order", hash: null };
  let txHash: Hex;
  try {
    txHash = (await d.api.relay({ intentId: b.intentId, signature })).data.txHash;
  } catch (e) {
    const code = e instanceof ApiError ? e.code : "UNKNOWN";
    const maybe = !(e instanceof ApiError) || MAYBE_SUBMITTED.has(e.code);
    onStep({
      ...relay,
      status: maybe ? "unknown" : "failed",
      block: null,
      error: maybe ? UNKNOWN_TEXT : "The relay refused this order.",
    });
    throw new RelayRefused(signed, code, null, e instanceof ApiError ? e.details : undefined);
  }
  try {
    await waitForHash(d, txHash, relay.label, onStep, {
      id: relay.id,
      to: order.market,
      verify: proveFill(d, signed),
    });
  } catch (e) {
    if (!(e instanceof TxError)) throw e;
    // Not seen on chain yet (hash kept), or mined without this order's fill: reverted, wrong `to`,
    // no owner Trade log, or the authorization unused. sendSignedBuy's simulation refuses if used.
    throw new RelayRefused(signed, e.hash !== null ? "UNCONFIRMED" : "NOT_FILLED", txHash);
  }
  return { path: "relay", hash: txHash };
}

/** Spec §6.2: gate, on-chain re-quote, then the signed relay path or the direct path. */
export async function buy(
  d: FlowDeps,
  i: BuyInput,
  onStep: OnStep,
): Promise<{ path: "relay" | "direct"; hash: Hex }> {
  const slippage = requireSlippage(i.slippageBps);
  const isMarket = await requireShown(d, i, "buy");
  const maxTotal = maxTotalFor(i.quotedTotal, slippage);
  let now = await priceNow(d, "buy", i, maxTotal);

  // A contract account or an EIP-7702 delegated account has code: the relay refuses it (B41), so
  // skip the signed path entirely. Nothing is built for signing and nothing is signed.
  let relay = i.relayAllowed;
  if (relay) {
    const code = await d.reader.getCode({ address: d.account });
    if (code !== undefined && code !== "0x") relay = false;
  }

  if (relay) {
    const build = async (n: PriceNow, mode: "auto" | "permit2"): Promise<Built> => {
      const { deadline, isFresh } = n;
      const { market, outcome, shares, haltTs } = i;
      const { builder } = d.cfg;
      const both = { market, owner: d.account, outcome, builder };
      const { data } = await d.api.build({
        ...both,
        side: "buy",
        shares: shares.toString(),
        maxTotal: maxTotal.toString(),
        deadline: Number(deadline),
        mode,
      });
      return { b: data, order: { ...both, shares, maxTotal, deadline, haltTs }, isFresh };
    };
    let built: Built | null = null;
    try {
      built = await build(now, "auto");
    } catch (e) {
      // Build-time answers only: nothing is signed yet, so the direct path is safe.
      if (!(e instanceof ApiError && FALLBACK.has(e.code))) throw e;
    }
    if (built !== null && (built.b.mode === "eip3009" || built.b.mode === "permit2")) {
      const rebuild = async (mode: "auto" | "permit2") =>
        build(await priceNow(d, "buy", i, maxTotal), mode);
      return relayBuy(d, built, isMarket, rebuild, onStep);
    }
    // Falling back after a round trip to the API: price and chain time are read again for the direct order.
    now = await priceNow(d, "buy", i, maxTotal);
  }

  // An approval takes wallet time: the price, the halt and the deadline are read again.
  if (await ensureAllowance(d, d.contracts.usdg, i.market, maxTotal, onStep))
    now = await priceNow(d, "buy", i, maxTotal);
  const hash = await sendFresh(d, "buy", i, maxTotal, now, "Buy shares", onStep);
  return { path: "direct", hash };
}

type PriceNow = { deadline: bigint; isFresh: () => boolean };

/** The order's price at the latest block, held against `bound` (the limit that the review showed), and the deadline from the
 *  same block. Throws when the price is past the limit or trading has ended. */
async function priceNow(
  d: FlowDeps,
  side: "buy" | "sell",
  i: Pick<BuyInput, "market" | "outcome" | "shares" | "haltTs">,
  bound: bigint,
): Promise<PriceNow> {
  const block = await latest(d);
  const at = Date.now();
  const [gross, fee] = await d.reader.readContract({
    address: i.market,
    abi: lMSRMarketAbi,
    functionName: side === "buy" ? "quoteBuy" : "quoteSell",
    args: [i.outcome, i.shares, d.account],
    blockNumber: block.number,
  });
  checkQuoteBound(side, side === "buy" ? gross + fee : gross - fee, bound);
  return {
    deadline: deadlineAt(block.ts, i.haltTs),
    isFresh: () => Date.now() - at <= FRESH_MS,
  };
}

/** Sends the trade from the wallet. When preparing it took long, price, halt and deadline are read again before the wallet
 *  opens. */
async function sendFresh(
  d: FlowDeps,
  side: "buy" | "sell",
  i: Pick<BuyInput, "market" | "outcome" | "shares" | "haltTs">,
  bound: bigint,
  first: PriceNow,
  label: string,
  onStep: OnStep,
): Promise<Hex> {
  let now = first;
  const call = (): Call => ({
    address: i.market,
    abi: lMSRMarketAbi,
    functionName: side,
    args: [i.outcome, i.shares, bound, now.deadline, d.cfg.builder],
  });
  const renew = async () => {
    if (now.isFresh()) return null;
    now = await priceNow(d, side, i, bound);
    return call();
  };
  return (await sendCall(d, call(), label, onStep, renew)).transactionHash;
}

/**
 * The relay order the API reports mined, checked on the site's own RPC before it is shown as filled
 * (B7, §6.4 relay receipt): the receipt goes to the market, succeeded, holds the market's Trade log
 * for the owner and, for EIP-3009, the authorization reads used at that block. Any failure, an
 * unreadable receipt included, is "failed": the dialog then shows the order as unknown and never
 * offers it again.
 */
export async function proveRelayFill(
  d: Pick<FlowDeps, "reader" | "contracts">,
  signed: SignedBuy,
  txHash: Hex,
  onStep: OnStep,
): Promise<"proven" | "failed"> {
  try {
    await waitForHash(d, txHash, "Relay the order", onStep, {
      to: signed.intent.market,
      verify: proveFill(d, signed),
    });
    return "proven";
  } catch {
    return "failed";
  }
}

/**
 * B39: sends an order the user already signed, from the user's wallet, on the user's explicit action.
 * The authorization is single-use, so whoever submits it, it fills at most once.
 */
export async function sendSignedBuy(d: FlowDeps, signed: SignedBuy, onStep: OnStep): Promise<Hex> {
  const t = signed.intent;
  if (t.owner.toLowerCase() !== d.account.toLowerCase()) {
    throw new GuardError("intent.owner", "This signed order belongs to another account.");
  }
  await requireMarket(d, t.market);
  let at = 0;
  const requireValid = async () => {
    const block = await latest(d);
    at = Date.now();
    if (BigInt(block.ts) >= signed.deadline) {
      throw new GuardError(
        "intent.deadline",
        "This signed order has expired. Start again from a fresh quote.",
      );
    }
  };
  await requireValid();
  const tuple = {
    market: t.market,
    owner: t.owner,
    outcome: t.outcome,
    shares: t.shares,
    maxTotal: t.maxTotal,
    deadline: t.deadline,
    builder: t.builder,
    salt: t.salt,
  };
  let call: Call;
  if (signed.mode === "eip3009") {
    const sig = parseSignature(signed.signature);
    const v = sig.v !== undefined ? Number(sig.v) : 27 + sig.yParity;
    call = {
      address: t.market,
      abi: lMSRMarketAbi,
      functionName: "buyWithAuthorization",
      args: [tuple, 0n, signed.deadline, v, sig.r, sig.s],
    };
  } else {
    if (signed.permit === null)
      throw new GuardError("typed.present", "The Permit2 data is missing.");
    call = {
      address: t.market,
      abi: lMSRMarketAbi,
      functionName: "buyWithPermit2",
      args: [tuple, signed.permit, signed.signature],
    };
  }
  const renew = async () => {
    if (Date.now() - at <= FRESH_MS) return null;
    await requireValid();
    return call;
  };
  return (await sendCall(d, call, "Buy shares", onStep, renew)).transactionHash;
}

/** Spec §6.3: on-chain re-quote, minNet, then a direct sell. */
export async function sell(d: FlowDeps, i: SellInput, onStep: OnStep): Promise<Hex> {
  await requireShown(d, i, "sell");
  const minNet = minNetFor(i.quotedNet, requireSlippage(i.slippageBps));
  const now = await priceNow(d, "sell", i, minNet);
  return sendFresh(d, "sell", i, minNet, now, "Sell shares", onStep);
}

/** One claim(account) per market, skipping markets whose on-chain claimable(account) is 0. */
export async function claim(d: FlowDeps, markets: Address[], onStep: OnStep): Promise<Hex[]> {
  const out: Hex[] = [];
  for (const market of markets) {
    await requireMarket(d, market);
    const owed = await d.reader.readContract({
      address: market,
      abi: lMSRMarketAbi,
      functionName: "claimable",
      args: [d.account],
    });
    if (owed === 0n) continue;
    out.push(
      await send(
        d,
        { address: market, abi: lMSRMarketAbi, functionName: "claim", args: [d.account] },
        "Claim payout",
        onStep,
      ),
    );
  }
  return out;
}

/** Expected assets per HousePool.withdrawInstant: floor(shares × navInstant / supply) less ceil(exit fee). */
const MOVED = "The pool's value has moved since you saw it. Look at the new figure and try again.";

/** A quote for a deposit older than this is made anew before the wallet opens. */
export const QUOTE_MS = 120_000;

/**
 * A deposit into the house pool from the wallet. `accepted`: the visitor has ticked the disclosure; nothing is sent
 * without it. `maxCostBps`: the most that the deposit may lose at once, 1% or what was confirmed. The pool is read on
 * the chain again before the exact approval and, because the wallet takes its time, after it.
 */
export async function deposit(
  d: FlowDeps,
  i: { assets: bigint; least: bigint; maxCostBps: number; accepted: boolean },
  onStep: OnStep,
): Promise<Hex> {
  if (!i.accepted) throw new GuardError("deposit.accepted", NOT_ACCEPTED);
  const { pool, usdg } = d.contracts;
  let quotedAt = 0;
  const quote = async (): Promise<Call> => {
    quotedAt = Date.now();
    const p = await readPoolState(d.reader, { pool, usdg }, d.account);
    const refusal = depositRefusal(p, d.account, i.assets, i.least);
    if (refusal !== null) throw new GuardError("deposit.refused", refusal);
    // Asked again with the chain's figures of now: no more cost than what was shown, or confirmed above 1%.
    const e = entryOf(i.assets, p, i.maxCostBps);
    if (!e.fair) throw new GuardError("deposit.moved", MOVED);
    return {
      address: pool,
      abi: housePoolAbi,
      functionName: "deposit",
      args: [i.assets, d.account, e.minShares],
    };
  };
  let call = await quote();
  if (await ensureAllowance(d, usdg, pool, i.assets, onStep)) call = await quote();
  // HousePool.deposit has no deadline: an old quote could go through after the day has changed the pool.
  const renew = async () => (Date.now() - quotedAt > QUOTE_MS ? quote() : null);
  return (await sendCall(d, call, "Deposit", onStep, renew)).transactionHash;
}

/** `shown`: what the page said that the withdrawal pays. The least accepted is the limit below that, not below what a
 *  new read says; null when the page had no figure. */
export async function withdrawInstant(
  d: FlowDeps,
  shares: bigint,
  shown: bigint | null,
  slippageBps: number,
  onStep: OnStep,
): Promise<Hex> {
  const pool = d.contracts.pool;
  const block = await latest(d);
  const [nav, supply, limits] = await Promise.all([
    d.reader.readContract({
      address: pool,
      abi: housePoolAbi,
      functionName: "navInstant",
      blockNumber: block.number,
    }),
    d.reader.readContract({
      address: pool,
      abi: housePoolAbi,
      functionName: "totalSupply",
      blockNumber: block.number,
    }),
    d.reader.readContract({
      address: pool,
      abi: housePoolAbi,
      functionName: "limits",
      blockNumber: block.number,
    }),
  ]);
  const expected = previewInstant(shares, nav, supply, limits[2]).net;
  const minAssets = minOut(shown ?? expected, requireSlippage(slippageBps));
  if (expected < minAssets) throw new GuardError("withdraw.moved", MOVED);
  return send(
    d,
    {
      address: pool,
      abi: housePoolAbi,
      functionName: "withdrawInstant",
      args: [shares, d.account, minAssets],
    },
    "Withdraw now",
    onStep,
  );
}

export function requestWithdraw(d: FlowDeps, shares: bigint, onStep: OnStep): Promise<Hex> {
  return send(
    d,
    {
      address: d.contracts.pool,
      abi: housePoolAbi,
      functionName: "requestWithdraw",
      args: [shares, d.account],
    },
    "Request withdrawal",
    onStep,
  );
}

/** null when owedWithdrawal(account) is 0 on chain. */
export async function claimWithdrawal(d: FlowDeps, onStep: OnStep): Promise<Hex | null> {
  const owed = await d.reader.readContract({
    address: d.contracts.pool,
    abi: housePoolAbi,
    functionName: "owedWithdrawal",
    args: [d.account],
  });
  if (owed === 0n) return null;
  return send(
    d,
    {
      address: d.contracts.pool,
      abi: housePoolAbi,
      functionName: "claimWithdrawal",
      args: [d.account],
    },
    "Collect owed payout",
    onStep,
  );
}

/** The staked token. Without a staking contract nothing may be sent: a call to an address without code succeeds and does
 *  nothing. */
function requireStaking(d: FlowDeps): Address {
  if (d.contracts.clsr === null) throw new GuardError("staking.closed", STAKING_CLOSED);
  return d.contracts.clsr;
}

/** The amount that the contract credited (its Staked event); null when the receipt does not show the event. */
export async function stake(d: FlowDeps, amount: bigint, onStep: OnStep): Promise<bigint | null> {
  const clsr = requireStaking(d);
  const { staking } = d.contracts;
  await ensureAllowance(d, clsr, staking, amount, onStep);
  const receipt = await sendCall(
    d,
    { address: staking, abi: clsrStakingAbi, functionName: "stake", args: [amount] },
    "Stake",
    onStep,
  );
  const [staked] = parseEventLogs({
    abi: clsrStakingAbi,
    eventName: "Staked",
    args: { account: d.account },
    logs: receipt.logs.filter((log) => sameAddr(log.address, staking)),
  });
  return staked?.args.amount ?? null;
}

export async function unstake(d: FlowDeps, amount: bigint, onStep: OnStep): Promise<Hex> {
  requireStaking(d);
  return send(
    d,
    { address: d.contracts.staking, abi: clsrStakingAbi, functionName: "unstake", args: [amount] },
    "Unstake",
    onStep,
  );
}

/** FeeRouter.claimBuilder(builder, markets), with the connected account as the builder. */
export function claimBuilder(d: FlowDeps, markets: Address[], onStep: OnStep): Promise<Hex> {
  return send(
    d,
    {
      address: d.contracts.router,
      abi: feeRouterAbi,
      functionName: "claimBuilder",
      args: [d.account, markets],
    },
    "Claim builder rebates",
    onStep,
  );
}

/** Spec §8.3 (B30): ClosariApiKey(bytes32 keyHash, address account, uint64 issuedAt). */
export async function signApiKeyLink(
  d: Pick<SendDeps, "wallet" | "account" | "gate"> & { chainId: number },
  keyHash: Hex,
  issuedAt: number,
  onStep: OnStep,
): Promise<Hex> {
  d.gate.ask();
  const base = { id: stepId("Link the API key"), label: "Link the API key", hash: null };
  onStep({ ...base, status: "wallet", block: null, error: null });
  let signature: Hex;
  try {
    signature = await d.wallet.signTypedData({
      account: d.account,
      domain: { name: "Closari API", version: "1", chainId: d.chainId },
      types: {
        ClosariApiKey: [
          { name: "keyHash", type: "bytes32" },
          { name: "account", type: "address" },
          { name: "issuedAt", type: "uint64" },
        ],
      },
      primaryType: "ClosariApiKey",
      message: { keyHash, account: d.account, issuedAt: BigInt(issuedAt) },
    });
  } catch (e) {
    throw failStep(onStep, base, toTxError(e, "wallet"));
  }
  onStep({ ...base, status: "confirmed", block: null, error: null });
  return signature;
}
