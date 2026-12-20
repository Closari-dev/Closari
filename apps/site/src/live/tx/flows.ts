import { clsrStakingAbi, feeRouterAbi, housePoolAbi, lMSRMarketAbi } from "@closari/core";
import type { Abi, Address, Hex, WalletClient } from "viem";
import { type ApiClient, ApiError } from "../api/client.ts";
import type { BuildResponse } from "../api/types.ts";
import { type Contracts, withMarketFacts } from "../chain/discover.ts";
import type { LiveConfig } from "../config.ts";
import {
  checkBuild,
  checkQuoteBound,
  GuardError,
  type Order,
  typedDataForSigning,
} from "./guard.ts";
import { clampSlippage, deadlineFor, maxTotalFor, minNetFor, minOut } from "./order.ts";
import {
  type Call,
  failStep,
  type SendDeps,
  sendCall,
  stepId,
  TxError,
  type TxStep,
  toTxError,
  waitForHash,
} from "./send.ts";

export type FlowDeps = SendDeps & {
  api: ApiClient;
  contracts: Contracts;
  cfg: LiveConfig;
  isMarket: (m: Address) => Promise<boolean>;
};
export type BuyInput = {
  market: Address;
  outcome: number;
  shares: bigint;
  quotedTotal: bigint;
  slippageBps: number;
  haltTs: number;
  relayAllowed: boolean;
};
export type SellInput = {
  market: Address;
  outcome: number;
  shares: bigint;
  quotedNet: bigint;
  slippageBps: number;
  haltTs: number;
};
type OnStep = (s: TxStep) => void;

// USDG's EIP-712 domain separator: not in iUSDGAbi, so a one-function local ABI.
const domainSeparatorAbi = [
  {
    type: "function",
    name: "DOMAIN_SEPARATOR",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "bytes32" }],
  },
] as const;

// Minimal ERC-20 surface for exact approvals of USDG and CLSR (no core ABI covers CLSR).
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

/** HousePool.DEAD_SHARES, a constant in the contract. */
const DEAD_SHARES = 1_000n;
const BPS = 10_000n;
const FALLBACK = new Set([
  "RELAY_DISABLED",
  "RELAY_ACCOUNT_CAP",
  "RELAY_GLOBAL_CAP",
  "USDG_MODE_CHANGED",
]);

async function send(d: FlowDeps, call: Call, label: string, onStep: OnStep): Promise<Hex> {
  return (await sendCall(d, call, label, onStep)).transactionHash;
}

async function requireMarket(d: FlowDeps, market: Address): Promise<void> {
  if (!(await d.isMarket(market))) {
    throw new GuardError("market.known", "This is not a Closari market.");
  }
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
    throw new GuardError("intent.deadline", "Trading has halted for this market.");
  }
}

function approveLabel(d: FlowDeps, token: Address): string {
  const t = token.toLowerCase();
  if (t === d.contracts.usdg.toLowerCase()) return "Approve USDG";
  if (t === d.contracts.clsr.toLowerCase()) return "Approve CLSR";
  return "Approve";
}

/** Sends an exact approve(spender, amount) only when the allowance is short. Never an unlimited one. */
export async function ensureAllowance(
  d: FlowDeps,
  token: Address,
  spender: Address,
  amount: bigint,
  onStep: OnStep,
): Promise<void> {
  const allowance = await d.reader.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [d.account, spender],
  });
  if (allowance >= amount) return;
  await sendCall(
    d,
    { address: token, abi: erc20Abi as Abi, functionName: "approve", args: [spender, amount] },
    approveLabel(d, token),
    onStep,
  );
}

async function relayBuy(
  d: FlowDeps,
  b: BuildResponse,
  order: Order,
  onStep: OnStep,
): Promise<{ path: "relay"; hash: Hex }> {
  const usdgDomainSeparator = await d.reader.readContract({
    address: d.contracts.usdg,
    abi: domainSeparatorAbi,
    functionName: "DOMAIN_SEPARATOR",
  });
  const facts = await withMarketFacts(d.reader, d.contracts, order.market);
  checkBuild(order, b, {
    chainId: d.cfg.chainId,
    usdg: d.contracts.usdg,
    usdgDomainSeparator,
    permit2: facts.permit2,
    witnessTypeString: facts.witnessTypeString,
    isMarket: true, // requireMarket passed before the build
  });
  if (b.mode === "permit2") {
    await ensureAllowance(
      d,
      d.contracts.usdg,
      facts.permit2 as Address,
      BigInt(b.intent.maxTotal),
      onStep,
    );
  }
  const base = { id: stepId("Sign the order"), label: "Sign the order", hash: null };
  onStep({ ...base, status: "wallet", block: null, error: null });
  let signature: Hex;
  try {
    // checkBuild ran on typedDataForSigning's output, so what is signed is what was checked.
    signature = await d.wallet.signTypedData({
      account: d.account,
      ...typedDataForSigning(b.typedData as NonNullable<BuildResponse["typedData"]>),
    } as never);
  } catch (e) {
    throw failStep(onStep, base, toTxError(e, "wallet"));
  }
  let txHash: Hex;
  try {
    txHash = (await d.api.relay({ intentId: b.intentId, signature })).data.txHash;
  } catch (e) {
    const text =
      e instanceof ApiError && FALLBACK.has(e.code)
        ? "The relay is not available, so the buy is sent directly."
        : "The relay could not send the order.";
    onStep({ ...base, status: "failed", block: null, error: text });
    throw e;
  }
  await waitForHash(d, txHash, "Buy shares", onStep, { id: base.id, to: order.market });
  return { path: "relay", hash: txHash };
}

/** Spec §6.2: gate, on-chain re-quote, then the signed relay path or the direct path. */
export async function buy(
  d: FlowDeps,
  i: BuyInput,
  onStep: OnStep,
): Promise<{ path: "relay" | "direct"; hash: Hex }> {
  await requireMarket(d, i.market);
  const block = await latest(d);
  const [gross, fee] = await d.reader.readContract({
    address: i.market,
    abi: lMSRMarketAbi,
    functionName: "quoteBuy",
    args: [i.outcome, i.shares, d.account],
    blockNumber: block.number,
  });
  const maxTotal = maxTotalFor(i.quotedTotal, clampSlippage(i.slippageBps));
  checkQuoteBound("buy", gross + fee, maxTotal);
  const deadline = deadlineAt(block.ts, i.haltTs);
  const order: Order = {
    market: i.market,
    owner: d.account,
    outcome: i.outcome,
    shares: i.shares,
    maxTotal,
    haltTs: i.haltTs,
    builder: d.cfg.builder,
  };

  if (i.relayAllowed) {
    try {
      const b = (
        await d.api.build({
          market: i.market,
          owner: d.account,
          outcome: i.outcome,
          side: "buy",
          shares: i.shares.toString(),
          maxTotal: maxTotal.toString(),
          deadline: Number(deadline),
          builder: d.cfg.builder,
          mode: "auto",
        })
      ).data;
      if (b.mode === "eip3009" || b.mode === "permit2") return await relayBuy(d, b, order, onStep);
    } catch (e) {
      if (!(e instanceof ApiError && FALLBACK.has(e.code))) throw e;
    }
  }

  await ensureAllowance(d, d.contracts.usdg, i.market, maxTotal, onStep);
  const hash = await send(
    d,
    {
      address: i.market,
      abi: lMSRMarketAbi,
      functionName: "buy",
      args: [i.outcome, i.shares, maxTotal, deadline, d.cfg.builder],
    },
    "Buy shares",
    onStep,
  );
  return { path: "direct", hash };
}

/** Spec §6.3: on-chain re-quote, minNet, then a direct sell. */
export async function sell(d: FlowDeps, i: SellInput, onStep: OnStep): Promise<Hex> {
  await requireMarket(d, i.market);
  const block = await latest(d);
  const [gross, fee] = await d.reader.readContract({
    address: i.market,
    abi: lMSRMarketAbi,
    functionName: "quoteSell",
    args: [i.outcome, i.shares, d.account],
    blockNumber: block.number,
  });
  const minNet = minNetFor(i.quotedNet, clampSlippage(i.slippageBps));
  checkQuoteBound("sell", gross - fee, minNet);
  const deadline = deadlineAt(block.ts, i.haltTs);
  return send(
    d,
    {
      address: i.market,
      abi: lMSRMarketAbi,
      functionName: "sell",
      args: [i.outcome, i.shares, minNet, deadline, d.cfg.builder],
    },
    "Sell shares",
    onStep,
  );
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

/** Expected shares per HousePool._deposit: supply 0 → assets − DEAD_SHARES, else floor(assets × supply / nav). */
export async function deposit(
  d: FlowDeps,
  assets: bigint,
  slippageBps: number,
  onStep: OnStep,
): Promise<Hex> {
  const pool = d.contracts.pool;
  const block = await latest(d);
  const [nav, supply] = await Promise.all([
    d.reader.readContract({
      address: pool,
      abi: housePoolAbi,
      functionName: "navDeposit",
      blockNumber: block.number,
    }),
    d.reader.readContract({
      address: pool,
      abi: housePoolAbi,
      functionName: "totalSupply",
      blockNumber: block.number,
    }),
  ]);
  let expected: bigint;
  if (supply === 0n) {
    if (assets <= DEAD_SHARES) {
      throw new TxError("revert", "FirstDepositTooSmall", "The first deposit is too small.");
    }
    expected = assets - DEAD_SHARES;
  } else {
    if (nav === 0n) throw new TxError("revert", "PoolInsolvent", "The pool cannot take deposits.");
    expected = (assets * supply) / nav;
  }
  const minShares = minOut(expected, clampSlippage(slippageBps));
  await ensureAllowance(d, d.contracts.usdg, pool, assets, onStep);
  return send(
    d,
    {
      address: pool,
      abi: housePoolAbi,
      functionName: "deposit",
      args: [assets, d.account, minShares],
    },
    "Deposit",
    onStep,
  );
}

/** Expected assets per HousePool.withdrawInstant: floor(shares × navInstant / supply) less ceil(exit fee). */
export async function withdrawInstant(
  d: FlowDeps,
  shares: bigint,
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
  const exitFeeBps = BigInt(limits[2]);
  const gross = supply === 0n ? 0n : (shares * nav) / supply;
  const fee = (gross * exitFeeBps + BPS - 1n) / BPS;
  const expected = gross - fee;
  const minAssets = minOut(expected, clampSlippage(slippageBps));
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

export async function stake(d: FlowDeps, amount: bigint, onStep: OnStep): Promise<Hex> {
  await ensureAllowance(d, d.contracts.clsr, d.contracts.staking, amount, onStep);
  return send(
    d,
    { address: d.contracts.staking, abi: clsrStakingAbi, functionName: "stake", args: [amount] },
    "Stake",
    onStep,
  );
}

export function unstake(d: FlowDeps, amount: bigint, onStep: OnStep): Promise<Hex> {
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
  d: { wallet: WalletClient; account: Address; chainId: number },
  keyHash: Hex,
  issuedAt: number,
): Promise<Hex> {
  try {
    return await d.wallet.signTypedData({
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
    throw toTxError(e, "wallet");
  }
}
