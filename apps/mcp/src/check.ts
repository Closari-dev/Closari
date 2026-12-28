// What the API built is handed to an agent only when it is what the agent asked for. Every call is encoded here again from the
// request and compared, a signature request goes through the check that the site uses (@closari/core/guard), and only what was
// compared is passed on, in this server's own words. The README says what this cannot see.
import { iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { BASE, COIN, DEPLOYED } from "@closari/core/chain";
import {
  checkBuild,
  EXPECTED_WITNESS_TYPE_STRING,
  GuardError,
  type GuardFacts,
  type Signable,
} from "@closari/core/guard";
import { type Address, encodeFunctionData, erc20Abi, type Hex, parseAbi, zeroAddress } from "viem";
import { ApiFailure } from "./api/client.ts";
import type { BuildResult, ClaimsBuild, Meta, Quote } from "./api/types.ts";
import { type Call, claimCall, sellCall } from "./chain/calls.ts";
import type { ChainReader } from "./chain/reader.ts";
import { CHECK_TEXT, MCP_MESSAGES } from "./copy.ts";
import type { ToolDeps } from "./tools/define.ts";

/** Uniswap's Permit2, at the same address on every chain; the markets are deployed with it. */
export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const BPS = 10_000n;
const WAD = 10n ** 18n;
export const DEFAULT_SLIPPAGE_BPS = 50;
export const DEADLINE_SECONDS = 120;
/** The highest fee that the factory lets a market have: 2% and a ramp of 5% (contracts/src/lib/Constants.sol). */
const MAX_FEE_BPS = 700n;
/** Far above what a trade needs. */
export const MAX_GAS = 5_000_000n;
/** How far the time of the API's quote may lie ahead of this computer's clock, in seconds. */
export const CLOCK_SLACK = 600;

export function refuse(check: string): never {
  throw new ApiFailure("ANSWER_REFUSED", MCP_MESSAGES.ANSWER_REFUSED, 0, { check });
}
const need = (ok: boolean, check: string): void => {
  if (!ok) refuse(check);
};
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** How long an exit waits for the chain before it goes on without it. */
export const EXIT_WAIT_MS = 5_000;
function within<T>(p: Promise<T>, exit: boolean): Promise<T> {
  if (!exit) return p;
  p.catch(() => {}); // a failure after the wait is over
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    const why = new ApiFailure("CHAIN_UNAVAILABLE", MCP_MESSAGES.CHAIN_UNAVAILABLE, 0);
    timer = setTimeout(() => fail(why), EXIT_WAIT_MS);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** The addresses that an answer has to name, and where they are from. */
export type Known = {
  chainId: number;
  usdc: Address;
  domainSeparator: Hex;
  pool: Address;
  /** Asks the factory; null without a chain that answers. */
  isMarket: ((m: Address) => Promise<boolean>) | null;
};

const ON_BASE: Omit<Known, "isMarket"> = {
  chainId: BASE.id,
  usdc: COIN.address,
  domainSeparator: COIN.domainSeparator,
  pool: DEPLOYED.pool,
};

async function fromChain(chain: ChainReader, chainId: number): Promise<Known> {
  const [id, c] = await Promise.all([chain.chainId(), chain.contracts()]);
  need(id === chainId, "rpc.chainId");
  const head = await chain.head();
  const isBaseCoin = chainId === BASE.id && same(c.usdg, COIN.address);
  return {
    chainId,
    usdc: c.usdg,
    pool: c.pool,
    domainSeparator: isBaseCoin
      ? COIN.domainSeparator
      : await chain.read<Hex>(
          {
            address: c.usdg,
            abi: parseAbi(["function DOMAIN_SEPARATOR() view returns (bytes32)"]),
            functionName: "DOMAIN_SEPARATOR",
          },
          head,
        ),
    isMarket: (m) =>
      chain.read<boolean>(
        { address: c.factory, abi: marketFactoryAbi, functionName: "isMarket", args: [m] },
        head,
      ),
  };
}

/**
 * From the chain when there is a connection, else what is fixed for Base. When the connection does not answer, a buy waits for
 * it (`exit: false`); an exit goes on with the fixed addresses, because nobody may be kept in by a node that is down.
 */
export async function knownOf(
  { chain, cfg }: Pick<ToolDeps, "chain" | "cfg">,
  o: { exit: boolean },
): Promise<Known> {
  const fixed = { ...ON_BASE, isMarket: null };
  if (!chain) return cfg.chainId === BASE.id ? fixed : refuse("chain.unknown");
  try {
    return await within(fromChain(chain, cfg.chainId), o.exit);
  } catch (e) {
    const isDown = e instanceof ApiFailure && e.code === "CHAIN_UNAVAILABLE";
    const isFixed = cfg.chainId === BASE.id && same(cfg.factory ?? "", DEPLOYED.factory);
    if (o.exit && isDown && isFixed) return fixed;
    throw e;
  }
}

async function needMarkets(k: Known, markets: readonly Address[], exit: boolean): Promise<boolean> {
  if (!k.isMarket) return false;
  try {
    const found = await within(Promise.all(markets.map(k.isMarket)), exit);
    need(
      found.every((x) => x === true),
      "market.known",
    );
    return true;
  } catch (e) {
    if (exit && e instanceof ApiFailure && e.code === "CHAIN_UNAVAILABLE") return false;
    throw e;
  }
}

/** What was compared, for the agent to read. */
export const checkedOf = (k: Known, market?: boolean) => ({
  chainId: k.chainId,
  ...(market === undefined
    ? {}
    : { market: market ? CHECK_TEXT.marketCompared : CHECK_TEXT.marketNotCompared }),
});

export const needChain = (meta: Meta, k: Known): void =>
  need(meta.chainId === k.chainId, "chainId");

/** The answer's own frame, without anything that this server does not know. */
export const metaOf = ({ apiVersion, chainId, indexedBlock, headBlock }: Meta): Meta => ({
  ...{ apiVersion, chainId, indexedBlock, headBlock },
});

/** The API's call has to be this one, to the byte. Returns this server's own. */
export function sameCall(mine: Call, theirs: { to: string; data: string }, name: string): Call {
  need(same(theirs.to, mine.to), `${name}.to`);
  need(same(theirs.data, mine.data), `${name}.data`);
  return mine;
}

export type TradeRequest = {
  market: Address;
  owner: Address;
  outcome: number;
  side: "buy" | "sell";
  shares: bigint;
  /** The caller's own maxTotal (buy) or minNet (sell). */
  limit: bigint | undefined;
  slippageBps: number | undefined;
  deadline: number | undefined;
  builder: Address | undefined;
  mode: "auto" | "eip3009" | "permit2" | "direct";
};

/** The quote answers the question that was asked, its numbers add up, and it asks no more than such shares can cost: a share
 *  pays 1 USDC at most, so its price is below that. */
function checkQuote(i: TradeRequest, q: Quote): Quote {
  need(q.side === i.side && q.outcome === i.outcome, "quote.order");
  const shares = BigInt(q.shares);
  need(shares === i.shares && shares > 0n, "quote.shares");
  const gross = BigInt(q.gross);
  const fee = BigInt(q.fee);
  // The contract rounds a cost up by at most two of the smallest units.
  need(gross <= shares + 2n, "quote.gross");
  need(fee <= (gross * MAX_FEE_BPS) / BPS + 1n, "quote.fee");
  need(BigInt(q.total) === (i.side === "buy" ? gross + fee : gross - fee), "quote.total");
  need(BigInt(q.avgPriceWad) === (gross * WAD) / shares, "quote.average");
  return {
    block: q.block,
    blockTs: q.blockTs,
    side: q.side,
    outcome: q.outcome,
    shares: q.shares,
    gross: q.gross,
    fee: q.fee,
    total: q.total,
    avgPriceWad: q.avgPriceWad,
    pricesWad: q.pricesWad,
    priceAfterWad: q.priceAfterWad,
    priceAfterSource: q.priceAfterSource,
    discountBps: q.discountBps,
    rampActive: q.rampActive,
    haltTs: q.haltTs,
  };
}

/** The limit that the API has to have used: the caller's own, or the one that follows from the quote that is shown. */
function limitOf(i: TradeRequest, q: Quote): bigint {
  if (i.limit !== undefined) return i.limit;
  const total = BigInt(q.total);
  const slip = BigInt(i.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
  return i.side === "buy" ? (total * (BPS + slip) + BPS - 1n) / BPS : (total * (BPS - slip)) / BPS;
}

type Json = Record<string, unknown>;
const str = (v: unknown) => String(v);

/** The checked signature request again as the API writes it, with the fields that were compared and no other. */
function typedJson(
  s: Signable,
  i: TradeRequest,
  b: BuildResult["intent"],
): BuildResult["typedData"] {
  const { name, version, chainId, verifyingContract } = s.domain;
  const domain: Json = {
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
    chainId: Number(chainId),
    verifyingContract,
  };
  const m = s.message;
  const message: Json =
    s.primaryType === "ReceiveWithAuthorization"
      ? {
          from: i.owner,
          to: i.market,
          value: b.maxTotal,
          validAfter: "0",
          validBefore: b.deadline,
          nonce: m.nonce,
        }
      : {
          permitted: { token: (m.permitted as Json).token, amount: b.maxTotal },
          spender: i.market,
          nonce: str(m.nonce),
          deadline: b.deadline,
          witness: { ...b },
        };
  const types = Object.fromEntries(
    Object.entries(s.types).map(([k, fields]) => [
      k,
      fields.map((f) => ({ name: f.name, type: f.type })),
    ]),
  );
  return { domain, types, primaryType: s.primaryType, message };
}

const buyCall = (i: TradeRequest, limit: bigint, deadline: bigint, builder: Address): Call => ({
  to: i.market,
  data: encodeFunctionData({
    abi: iLMSRMarketAbi,
    functionName: "buy",
    args: [i.outcome, i.shares, limit, deadline, builder],
  }),
  value: "0",
});

function checkApprove(
  i: TradeRequest,
  b: BuildResult,
  limit: bigint,
  k: Known,
): BuildResult["approve"] {
  if (b.approve === null) return null;
  need(i.side === "buy" && b.mode !== "eip3009", "approve.unneeded");
  const spender = b.mode === "permit2" ? PERMIT2 : i.market;
  need(same(b.approve.spender, spender), "approve.spender");
  need(BigInt(b.approve.amount) === limit, "approve.amount");
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: "approve",
    args: [spender, limit],
  });
  const { to } = sameCall({ to: k.usdc, data, value: "0" }, b.approve, "approve");
  return { to, data, spender, amount: limit.toString() };
}

/** The trade that the API built, compared with the request. Everything returned was compared, or is a plain number. */
export async function checkedTrade(
  k: Known,
  i: TradeRequest,
  r: { data: BuildResult; meta: Meta },
  now: number,
): Promise<{ data: BuildResult; market: boolean }> {
  const b = r.data;
  needChain(r.meta, k);
  const exit = i.side === "sell";
  const market = await needMarkets(k, [i.market], exit);
  need(
    exit || i.mode === "direct" ? b.mode === "direct" : i.mode === "auto" || b.mode === i.mode,
    "mode",
  );
  const quote = checkQuote(i, b.quote);
  const limit = limitOf(i, quote);
  // A local chain has a time of its own; Base runs on real time.
  if (i.deadline === undefined && k.chainId === BASE.id)
    need(quote.blockTs <= now + CLOCK_SLACK, "quote.time");
  const deadline = BigInt(
    Math.min(i.deadline ?? quote.blockTs + DEADLINE_SECONDS, quote.haltTs - 1),
  );
  const builder = i.builder ?? zeroAddress;
  const facts: GuardFacts = {
    chainId: k.chainId,
    usdg: k.usdc,
    usdgDomainSeparator: k.domainSeparator,
    permit2: PERMIT2,
    witnessTypeString: EXPECTED_WITNESS_TYPE_STRING,
    isMarket: true, // asked above, where there is somebody to ask
  };
  let signable: Signable | null;
  try {
    const { market: m, owner, outcome, shares } = i;
    signable = checkBuild(
      {
        market: m,
        owner,
        outcome,
        shares,
        maxTotal: limit,
        deadline,
        haltTs: quote.haltTs,
        builder,
      },
      b,
      facts,
    );
  } catch (e) {
    if (e instanceof GuardError) refuse(e.check);
    throw e;
  }
  // The shared check allows less than was asked for. Here the API has to have used exactly the terms of the request.
  need(BigInt(b.intent.maxTotal) === limit, "intent.maxTotal");
  need(BigInt(b.intent.deadline) === deadline, "intent.deadline");
  need(
    b.witnessTypeString === (b.mode === "permit2" ? EXPECTED_WITNESS_TYPE_STRING : null),
    "witnessTypeString",
  );
  need(b.typedData === null || b.mode !== "direct", "typed.unneeded");
  // The market gives Permit2 the order's hash as the nonce, and takes no other.
  if (b.mode === "permit2")
    need(str(signable?.message.nonce) === BigInt(b.intentId).toString(), "typed.nonce");
  const mine = exit
    ? sellCall(i.market, { outcome: i.outcome, shares: i.shares, minNet: limit, deadline, builder })
    : buyCall(i, limit, deadline, builder);
  const gas = BigInt(b.direct.gas);
  need(gas > 0n && gas <= MAX_GAS, "direct.gas");
  const intent = {
    market: i.market,
    owner: i.owner,
    outcome: i.outcome,
    shares: i.shares.toString(),
    maxTotal: limit.toString(),
    deadline: deadline.toString(),
    builder,
    salt: b.intent.salt,
  };
  return {
    market,
    data: {
      intentId: b.intentId,
      mode: b.mode,
      intent,
      quote,
      typedData: signable && typedJson(signable, i, intent),
      witnessTypeString: b.witnessTypeString,
      direct: { ...sameCall(mine, b.direct, "direct"), gas: gas.toString() },
      approve: checkApprove(i, b, limit, k),
      fundsChecked: b.fundsChecked,
      gasSource: b.gasSource,
    },
  };
}

/** The claims that the API built for this account; `only` are the markets that were asked for. */
export async function checkedClaims(
  k: Known,
  account: Address,
  r: { data: ClaimsBuild; meta: Meta },
  only?: ReadonlySet<string>,
): Promise<{ data: ClaimsBuild; market: boolean | undefined }> {
  needChain(r.meta, k);
  need(same(r.data.account, account), "claim.account");
  const asked = r.data.calls.filter((c) => !only || only.has(c.market.toLowerCase()));
  const calls = asked.map((c) => ({
    market: c.market,
    amount: c.amount,
    ...sameCall(claimCall(c.market, account), c, "claim"),
  }));
  const markets = calls.map((c) => c.market);
  const market = calls.length ? await needMarkets(k, markets, true) : undefined;
  return { data: { account, calls }, market };
}

/** An exit from the pool: `mine` is the call for the request, encoded here. */
export function checkedPoolCall<K extends string>(
  k: Known,
  mine: Call,
  kind: K,
  r: { data: { kind: string; call: { to: string; data: string } }; meta: Meta },
): { kind: K; call: Call } {
  needChain(r.meta, k);
  need(r.data.kind === kind, "pool.kind");
  return { kind, call: sameCall(mine, r.data.call, "pool") };
}
