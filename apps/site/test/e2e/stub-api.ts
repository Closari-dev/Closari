// A stub of the M5a API routes the site calls (spec §10.2), answering from anvil. Every response object is
// annotated with its type from src/live/api/types.ts, so drift fails typecheck. Loopback only.
import { readFileSync } from "node:fs";
import {
  clsrStakingAbi,
  gas as gasRules,
  housePoolAbi,
  iUSDGAbi,
  lMSRMarketAbi,
  lmsr,
  marketFactoryAbi,
  poolCopy,
  poolMath,
  settlement,
  THRESHOLDS_NOTE,
  units,
} from "@closari/core";
import type { Server, ServerWebSocket } from "bun";
import {
  type Address,
  BaseError,
  createPublicClient,
  createWalletClient,
  getAddress,
  getTypesForEIP712Domain,
  type Hex,
  hashDomain,
  http,
  isAddress,
  isHex,
  type PublicClient,
  parseAbi,
  parseSignature,
  toHex,
  zeroAddress,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import type {
  Account,
  ApiMarket,
  ApiMarketDetail,
  ApiTrade,
  BuilderInfo,
  BuildRequest,
  BuildResponse,
  ClaimableEntry,
  Envelope,
  ErrorBody,
  ErrorCode,
  Geo,
  History,
  IntentStatus,
  KeyCreated,
  KeyLinked,
  Kind,
  MarketRule,
  MarketState,
  Meta,
  Paged,
  Pool,
  PoolChange,
  Position,
  Positions,
  Quote,
  RelayResponse,
  RelayStatus,
  Settlement,
  Stats,
  Status,
  StatusSettlement,
  StreamMessage,
  TradeIntent,
  TypedDataJson,
} from "../../src/live/api/types.ts";
import { intentFromApi, intentHash } from "../../src/live/tx/guard.ts";
import { MIN_GROSS } from "./template.ts";

// The API's rule text comes from core (Chainlink settlement spec §11.9), so the stub reads as the API does.
const SETTLEMENT_RULE = settlement.SETTLEMENT_RULE;
const VOID_RULE = settlement.VOID_RULE;
const price2 = (p8: bigint) =>
  `${p8 / 100_000_000n}.${(p8 % 100_000_000n).toString().padStart(8, "0").slice(0, 2)}`;
const iso = (ts: number) => new Date(ts * 1_000).toISOString();
function ruleOf(
  kind: Kind,
  ticker: string,
  date: string,
  edges: readonly bigint[],
  haltTs: number,
  closeTs: number,
): MarketRule {
  const outcome =
    kind === "ABOVE"
      ? `Outcome 1 if the ${ticker} settlement price for ${date} is above ${price2(edges[0] ?? 0n)}, else outcome 0.`
      : `The winning outcome is the number of edges (${edges.map(price2).join(", ")}) below the ${ticker} settlement price for ${date}.`;
  return {
    text: settlement.CLOSE_RULE_TEXT,
    settlement: SETTLEMENT_RULE,
    outcome,
    halt: `Trading ends at ${iso(haltTs)}, when the US market opens on that day. The result follows after the close at ${iso(closeTs)}.`,
    void: VOID_RULE,
  };
}
const CHAIN_ID = 31337;
const KINDS: readonly Kind[] = ["ABOVE", "RANGE"]; // Kind 2 is reserved and never listed
const STATES: readonly MarketState[] = ["TRADING", "RESOLVED", "VOIDED"];
const WAD = 10n ** 18n;
const RELAY_CAP = 20;
const DEADLINE_SECONDS = 120;
const STATUS_OF: Partial<Record<ErrorCode, number>> = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  GEO_BLOCKED: 451,
  MARKET_NOT_TRADING: 409,
  MARKET_HALTED: 409,
  SIMULATION_REVERTED: 422,
  RELAY_DISABLED: 503,
  RELAY_DUPLICATE: 409,
  RELAY_OWNER_CONTRACT: 422,
  RELAY_GAS_LIMIT: 422,
  RELAY_FEE_CAP: 503,
  CHAIN_TIME_LATE: 503,
  INTERNAL: 500,
};
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization",
};
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const usdgExtraAbi = parseAbi([
  "function name() view returns (string)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
]);

export type StubState = {
  geoBlocked: boolean;
  relayEnabled: boolean;
  /** When set, POST /v1/trades/relay answers this code after the user signed (B39, B41). */
  relayRefuse: ErrorCode | null;
};

export type StubOptions = {
  rpc: string;
  factory: Address;
  port: number;
  relayerKey: Hex;
  dayId: number;
  settlementPath: string;
  /** Ticker → token. The mock stock tokens have no symbol(), so the harness names them. */
  tokens: Record<string, Address>;
};

class HttpError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Cfg = {
  token: Address;
  dayId: number;
  kind: number;
  n: number;
  edges: readonly bigint[];
  priorWad: readonly bigint[];
  createdTs: bigint;
  openTs: bigint;
  haltTs: bigint;
  closeTs: bigint;
  multiplierSnapshot: bigint;
  bWad: bigint;
  budget: bigint;
  baseFeeBps: number;
  rampMaxBps: number;
};
type DayRow = {
  refPrice8: bigint;
  multiplierSnapshot: bigint;
  tieBandBps: number;
  markets: readonly Address[];
};
type Listed = { address: Address; ticker: string; token: Address; index: number; day: DayRow };
type TradeLog = {
  address: Address;
  blockNumber: bigint;
  logIndex: number;
  transactionHash: Hex;
  args: {
    owner?: Address;
    outcome?: number;
    isBuy?: boolean;
    shares?: bigint;
    gross?: bigint;
    fee?: bigint;
    builder?: Address;
    pricesWad?: readonly bigint[];
  };
};
type StoredIntent = {
  intent: TradeIntent;
  intentId: Hex;
  relay: {
    relayId: number;
    txHash: Hex;
    status: RelayStatus;
    createdAt: number;
  } | null;
};
type Socket = ServerWebSocket<{ channels: Set<string> }>;

const s = (v: bigint | number) => v.toString();
const dateOf = (dayId: number) => new Date(dayId * 86_400_000).toISOString().slice(0, 10);

export function startStubApi(o: StubOptions): { stop(): void; url: string; state: StubState } {
  const client = createPublicClient({
    chain: foundry,
    transport: http(o.rpc, { batch: true }),
    pollingInterval: 100,
    cacheTime: 0,
  }) as PublicClient;
  const relayer = privateKeyToAccount(o.relayerKey);
  const relayWallet = createWalletClient({
    account: relayer,
    chain: foundry,
    transport: http(o.rpc),
  });
  const state: StubState = { geoBlocked: false, relayEnabled: true, relayRefuse: null };
  const date = dateOf(o.dayId);

  const read = <T>(
    address: Address,
    abi: unknown,
    functionName: string,
    args: unknown[] = [],
    blockNumber?: bigint,
  ) =>
    client.readContract({ address, abi, functionName, args, blockNumber } as never) as Promise<T>;

  // ---------------------------------------------------------------- chain reads (cached where immutable)

  let contracts: Promise<{ pool: Address; staking: Address; usdg: Address }> | null = null;
  const core = () => {
    contracts ??= (async () => {
      const pool = await read<Address>(o.factory, marketFactoryAbi, "pool");
      const staking = await read<Address>(o.factory, marketFactoryAbi, "staking");
      const usdg = await read<Address>(pool, housePoolAbi, "USDG");
      return { pool, staking, usdg };
    })();
    return contracts;
  };

  /** Asked each time: the staking contract can appear and go. Without it an account looks like one without a stake. */
  const hasStaking = async () => {
    const code = await client.getCode({ address: (await core()).staking });
    return code !== undefined && code !== "0x";
  };

  let listedCache: Promise<Listed[]> | null = null;
  const listed = () => {
    listedCache ??= (async () => {
      const out: Listed[] = [];
      for (const [ticker, token] of Object.entries(o.tokens)) {
        const day = await read<DayRow>(o.factory, marketFactoryAbi, "dayInfo", [token, o.dayId]);
        day.markets.forEach((address, index) => {
          if (address !== zeroAddress) out.push({ address, ticker, token, index, day });
        });
      }
      return out;
    })().catch((e) => {
      listedCache = null;
      throw e;
    });
    return listedCache;
  };
  const cfgCache = new Map<string, Promise<Cfg>>();
  const cfgOf = (m: Address) => {
    const k = m.toLowerCase();
    let p = cfgCache.get(k);
    if (!p) {
      p = read<Cfg>(m, lMSRMarketAbi, "config");
      p.catch(() => cfgCache.delete(k));
      cfgCache.set(k, p);
    }
    return p;
  };
  const tsCache = new Map<bigint, number>();
  async function blockTs(n: bigint): Promise<number> {
    const hit = tsCache.get(n);
    if (hit !== undefined) return hit;
    const ts = Number((await client.getBlock({ blockNumber: n })).timestamp);
    tsCache.set(n, ts);
    return ts;
  }
  const head = async () => {
    const b = await client.getBlock({ blockTag: "latest" });
    return { number: b.number as bigint, ts: Number(b.timestamp) };
  };

  async function tradeLogs(
    addresses: Address[],
    fromBlock: bigint,
    toBlock?: bigint,
  ): Promise<TradeLog[]> {
    if (addresses.length === 0) return [];
    const logs = await client.getContractEvents({
      address: addresses,
      abi: lMSRMarketAbi,
      eventName: "Trade",
      fromBlock,
      toBlock,
    });
    return logs as unknown as TradeLog[];
  }

  async function findListed(a: string): Promise<Listed> {
    if (!isAddress(a)) throw new HttpError("BAD_REQUEST", "bad address");
    const hit = (await listed()).find((l) => l.address.toLowerCase() === a.toLowerCase());
    if (!hit) throw new HttpError("NOT_FOUND", "unknown market");
    return hit;
  }

  async function buildMarket(l: Listed, logs: TradeLog[]): Promise<ApiMarket> {
    const [cfg, st, prices] = await Promise.all([
      cfgOf(l.address),
      read<number>(l.address, lMSRMarketAbi, "state"),
      read<readonly bigint[]>(l.address, lMSRMarketAbi, "prices"),
    ]);
    const marketState = STATES[st] as MarketState;
    let winner: number | null = null;
    let voidReason: ApiMarket["voidReason"] = null;
    let voidPricesWad: string[] = [];
    if (marketState !== "TRADING") {
      const [w, reason, vp] = await read<readonly [number, number, readonly bigint[]]>(
        l.address,
        lMSRMarketAbi,
        "finalInfo",
      );
      if (marketState === "RESOLVED") winner = w;
      else {
        voidReason = settlement.voidReasonName(reason);
        voidPricesWad = vp.map(s);
      }
    }
    const mine = logs.filter((x) => x.address.toLowerCase() === l.address.toLowerCase());
    const volume = mine.reduce((a, x) => a + (x.args.gross ?? 0n), 0n);
    const kind = KINDS[cfg.kind] as Kind;
    // M5a encodeMarket: the prices after the last trade (read here from the chain, which equals them), else the prior.
    // The API's market view: the day's band and each edge's tie zone, token terms and the share equivalent.
    const zones = cfg.edges.map((e) => settlement.tieZoneBounds(e, l.day.tieBandBps));
    const m: ApiMarket = {
      address: getAddress(l.address),
      // The local chain lists the mock stock itself, without a view.
      token: getAddress(l.token),
      tokenIsView: false,
      stockToken: getAddress(l.token),
      ticker: l.ticker,
      date,
      dayId: o.dayId,
      slot: l.index,
      kind,
      outcomes: cfg.n,
      edges8: cfg.edges.map(s),
      edgesShareEquivalent8: cfg.edges.map((e) =>
        s(units.shareEquivalent(e, cfg.multiplierSnapshot)),
      ),
      shareEquivalentNote: units.DISPLAY_ONLY,
      bWad: s(cfg.bWad),
      budget: s(cfg.budget),
      multiplierSnapshot: s(cfg.multiplierSnapshot),
      priorWad: cfg.priorWad.map(s),
      baseFeeBps: cfg.baseFeeBps,
      rampMaxBps: cfg.rampMaxBps,
      state: marketState,
      winner,
      voidReason,
      voidPricesWad,
      settlePrice8: null,
      createdTs: Number(cfg.createdTs),
      openTs: Number(cfg.openTs),
      haltTs: Number(cfg.haltTs),
      closeTs: Number(cfg.closeTs),
      lastPricesWad: (mine.length ? prices : cfg.priorWad).map(s),
      volume: s(volume),
      trades: mine.length,
      rule: ruleOf(kind, l.ticker, date, cfg.edges, Number(cfg.haltTs), Number(cfg.closeTs)),
      tieBand: {
        bps: l.day.tieBandBps,
        zones8: zones.map(([lo, hi]) => [s(lo), s(hi)] as [string, string]),
        zonesShare8: zones.map(
          ([lo, hi]) =>
            [
              s(units.shareEquivalent(lo, cfg.multiplierSnapshot)),
              s(units.shareEquivalent(hi, cfg.multiplierSnapshot)),
            ] as [string, string],
        ),
      },
    };
    return m;
  }

  async function allMarkets(): Promise<ApiMarket[]> {
    const ls = await listed();
    const logs = await tradeLogs(
      ls.map((l) => l.address),
      0n,
    );
    return Promise.all(ls.map((l) => buildMarket(l, logs)));
  }

  async function quote(
    l: Listed,
    side: "buy" | "sell",
    outcome: number,
    shares: bigint,
    account: Address | null,
  ): Promise<Quote> {
    const b = await head();
    const [cfg, st] = await Promise.all([
      cfgOf(l.address),
      read<number>(l.address, lMSRMarketAbi, "state", [], b.number),
    ]);
    if (st !== 0) throw new HttpError("MARKET_NOT_TRADING", "market not trading");
    if (BigInt(b.ts) >= cfg.haltTs) throw new HttpError("MARKET_HALTED", "market halted");
    if (!Number.isInteger(outcome) || outcome < 0 || outcome >= cfg.n)
      throw new HttpError("BAD_REQUEST", "bad outcome");
    if (shares <= 0n) throw new HttpError("BAD_REQUEST", "bad shares");
    const { staking } = await core();
    const [[gross, fee], prices, discount] = await Promise.all([
      read<readonly [bigint, bigint]>(
        l.address,
        lMSRMarketAbi,
        side === "buy" ? "quoteBuy" : "quoteSell",
        [outcome, shares, account ?? zeroAddress],
        b.number,
      ).catch((e: unknown) => {
        const reason = e instanceof BaseError ? e.shortMessage.split("\n").pop() : String(e);
        throw new HttpError("SIMULATION_REVERTED", "quote reverted", { error: reason });
      }),
      read<readonly bigint[]>(l.address, lMSRMarketAbi, "prices", [], b.number),
      account && (await hasStaking())
        ? read<bigint>(staking, clsrStakingAbi, "discountBps", [account], b.number)
        : Promise.resolve(0n),
    ]);
    const after = lmsr.pricesAfter(prices, cfg.bWad, outcome, shares, side === "buy");
    const q: Quote = {
      block: Number(b.number),
      blockTs: b.ts,
      side,
      outcome,
      shares: s(shares),
      gross: s(gross),
      fee: s(fee),
      total: s(side === "buy" ? gross + fee : gross - fee),
      avgPriceWad: s((gross * WAD) / shares),
      pricesWad: prices.map(s),
      priceAfterWad: after.map(s),
      priceAfterSource: "offchain",
      discountBps: Number(discount),
      rampActive: BigInt(b.ts) >= cfg.haltTs - 1_800n,
      haltTs: Number(cfg.haltTs),
    };
    return q;
  }

  // ---------------------------------------------------------------- intents and the relay

  const intents = new Map<string, StoredIntent>();
  const relaysByOwner = new Map<string, number>();
  let relaySeq = 0;
  let usdgDomain: Promise<TypedDataJson["domain"]> | null = null;

  /** M5a D35: the token's name(), then versions "1" and "2" matched against DOMAIN_SEPARATOR(). */
  const domainOf = () => {
    usdgDomain ??= (async () => {
      const { usdg } = await core();
      const [name, separator] = await Promise.all([
        read<string>(usdg, usdgExtraAbi, "name"),
        read<Hex>(usdg, usdgExtraAbi, "DOMAIN_SEPARATOR"),
      ]);
      for (const version of ["1", "2"]) {
        const domain = { name, version, chainId: CHAIN_ID, verifyingContract: getAddress(usdg) };
        const h = hashDomain({
          domain,
          types: { EIP712Domain: getTypesForEIP712Domain({ domain }) },
        } as Parameters<typeof hashDomain>[0]);
        if (h.toLowerCase() === separator.toLowerCase()) return domain;
      }
      throw new HttpError("INTERNAL", "USDC domain not derivable");
    })().catch((e) => {
      usdgDomain = null;
      throw e;
    });
    return usdgDomain;
  };

  async function build(body: BuildRequest): Promise<BuildResponse> {
    if (state.geoBlocked) throw new HttpError("GEO_BLOCKED", "not available from this region");
    if (body.side !== "buy") throw new HttpError("BAD_REQUEST", "only buys are built");
    if (!isAddress(body.owner)) throw new HttpError("BAD_REQUEST", "bad owner");
    if (!/^\d+$/.test(body.shares ?? "")) throw new HttpError("BAD_REQUEST", "bad shares");
    if (!state.relayEnabled) throw new HttpError("RELAY_DISABLED", "relay is off");
    const l = await findListed(body.market);
    const owner = getAddress(body.owner);
    const q = await quote(l, "buy", body.outcome, BigInt(body.shares), owner);
    const slip = BigInt(body.slippageBps ?? 100);
    const maxTotal = body.maxTotal ?? s((BigInt(q.total) * (10_000n + slip) + 9_999n) / 10_000n);
    const intent: TradeIntent = {
      market: getAddress(l.address),
      owner,
      outcome: body.outcome,
      shares: body.shares,
      maxTotal,
      deadline: s(body.deadline ?? q.blockTs + DEADLINE_SECONDS),
      builder: body.builder ? getAddress(body.builder) : zeroAddress,
      salt: toHex(crypto.getRandomValues(new Uint8Array(32))),
    };
    const intentId = intentHash(intentFromApi(intent));
    const typedData: TypedDataJson = {
      domain: await domainOf(),
      types: {
        ReceiveWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: intent.owner,
        to: intent.market,
        value: intent.maxTotal,
        validAfter: "0",
        validBefore: intent.deadline,
        nonce: intentId,
      },
    };
    intents.set(intentId.toLowerCase(), { intent, intentId, relay: null });
    const res: BuildResponse = {
      intentId,
      mode: "eip3009",
      intent,
      quote: q,
      typedData,
      witnessTypeString: null,
      // The API's own calldata; the site encodes its own and never sends this.
      direct: { to: intent.market, data: "0x", value: "0", gas: "0" },
      approve: null,
      fundsChecked: true,
      gasSource: "fallback",
    };
    return res;
  }

  async function relay(body: { intentId?: unknown; signature?: unknown }): Promise<RelayResponse> {
    if (!state.relayEnabled) throw new HttpError("RELAY_DISABLED", "relay is off");
    if (!isHex(body.intentId) || !isHex(body.signature))
      throw new HttpError("BAD_REQUEST", "intentId and signature required");
    const rec = intents.get(body.intentId.toLowerCase());
    if (!rec) throw new HttpError("NOT_FOUND", "unknown intent");
    if (rec.relay) throw new HttpError("RELAY_DUPLICATE", "already relayed");
    if (state.relayRefuse) throw new HttpError(state.relayRefuse, "refused by the stub's control");
    const t = intentFromApi(rec.intent);
    const sig = parseSignature(body.signature);
    const v = sig.v !== undefined ? Number(sig.v) : 27 + sig.yParity;
    const call = {
      address: t.market,
      abi: lMSRMarketAbi,
      functionName: "buyWithAuthorization",
      args: [t, 0n, t.deadline, v, sig.r, sig.s],
      account: relayer,
    } as const;
    let gas: bigint;
    try {
      gas = gasRules.gasLimit(await client.estimateContractGas(call as never));
    } catch (e) {
      throw new HttpError("SIMULATION_REVERTED", "simulation reverted", {
        error: (e as Error).message.split("\n")[0],
      });
    }
    const txHash = await relayWallet.writeContract({ ...call, gas, chain: foundry } as never);
    const b = await head();
    relaySeq += 1;
    rec.relay = { relayId: relaySeq, txHash, status: "sent", createdAt: b.ts };
    const k = t.owner.toLowerCase();
    relaysByOwner.set(k, (relaysByOwner.get(k) ?? 0) + 1);
    const res: RelayResponse = { relayId: relaySeq, txHash };
    return res;
  }

  async function intentStatus(id: string): Promise<IntentStatus> {
    const rec = intents.get(id.toLowerCase());
    if (!rec) throw new HttpError("NOT_FOUND", "unknown intent");
    const { usdg } = await core();
    const executed = await read<boolean>(usdg, iUSDGAbi, "authorizationState", [
      rec.intent.owner,
      rec.intentId,
    ]);
    if (rec.relay && rec.relay.status === "sent") {
      const r = await client.getTransactionReceipt({ hash: rec.relay.txHash }).catch(() => null);
      if (r) rec.relay.status = r.status === "success" ? "mined" : "reverted";
    }
    const res: IntentStatus = {
      intentId: rec.intentId,
      owner: rec.intent.owner,
      market: rec.intent.market,
      mode: "eip3009",
      deadline: Number(rec.intent.deadline),
      stored: true,
      modeCurrent: true,
      executed,
      relay: rec.relay
        ? {
            relayId: rec.relay.relayId,
            txHash: rec.relay.txHash,
            status: rec.relay.status,
            errorCode: null,
            createdAt: rec.relay.createdAt,
          }
        : null,
    };
    return res;
  }

  // ---------------------------------------------------------------- accounts and the pool

  async function positions(a: string): Promise<Positions> {
    if (!isAddress(a)) throw new HttpError("BAD_REQUEST", "bad address");
    const account = getAddress(a);
    const markets = await allMarkets();
    const pos: Position[] = [];
    const claimable: ClaimableEntry[] = [];
    await Promise.all(
      markets.map(async (m) => {
        const held = await Promise.all(
          Array.from({ length: m.outcomes }, (_, i) =>
            read<bigint>(m.address, lMSRMarketAbi, "shares", [account, i]),
          ),
        );
        held.forEach((shares, i) => {
          if (shares === 0n) return;
          // M5a encodePosition. fees and net paid are analytics only; the stub does not track them.
          const p: Position = {
            market: m.address,
            ticker: m.ticker,
            date: m.date,
            kind: m.kind,
            state: m.state,
            winner: m.winner,
            voidReason: m.voidReason,
            haltTs: m.haltTs,
            outcome: i,
            shares: s(shares),
            feesPaid: "0",
            netPaid: "0",
            netPaidNote: "analytics only; never used for payouts",
          };
          pos.push(p);
        });
        const owed = await read<bigint>(m.address, lMSRMarketAbi, "claimable", [account]);
        if (owed > 0n) {
          const c: ClaimableEntry = { market: m.address, amount: s(owed) };
          claimable.push(c);
        }
      }),
    );
    pos.sort((x, y) => x.market.localeCompare(y.market) || x.outcome - y.outcome);
    claimable.sort((x, y) => (x.market < y.market ? -1 : 1));
    const res: Positions = { account, positions: pos, claimable, deferred: [] };
    return res;
  }

  async function accountOf(a: string): Promise<Account> {
    const p = await positions(a);
    const { pool, staking } = await core();
    const open = await hasStaking();
    const [mature, pending, discountBps, tiers, lpShares, navInstant, navDeposit, supply, owed] =
      await Promise.all([
        open ? read<bigint>(staking, clsrStakingAbi, "matureOf", [p.account]) : 0n,
        open
          ? read<readonly [bigint, bigint]>(staking, clsrStakingAbi, "pendingOf", [p.account])
          : ([0n, 0n] as const),
        open ? read<bigint>(staking, clsrStakingAbi, "discountBps", [p.account]) : 0n,
        open ? read<readonly bigint[]>(staking, clsrStakingAbi, "tiers") : [0n, 0n, 0n],
        read<bigint>(pool, housePoolAbi, "balanceOf", [p.account]),
        read<bigint>(pool, housePoolAbi, "navInstant"),
        read<bigint>(pool, housePoolAbi, "navDeposit"),
        read<bigint>(pool, housePoolAbi, "totalSupply"),
        read<bigint>(pool, housePoolAbi, "owedWithdrawal", [p.account]),
      ]);
    const tier = tiers.filter((t) => t !== 0n && t <= mature).length;
    const value = (nav: bigint) => (supply === 0n ? 0n : (lpShares * nav) / supply);
    const flows = await lpFlows(pool, p.account);
    const res: Account = {
      account: p.account,
      positions: p.positions,
      claimable: p.claimable,
      pnl: [],
      staking: {
        matureOf: s(mature),
        pendingOf: { amount: s(pending[0]), since: Number(pending[1]) },
        discountBps: Number(discountBps),
        tier,
      },
      lp: {
        balance: s(lpShares),
        valueAtNavInstant: s(value(navInstant)),
        valueAtNavDeposit: s(value(navDeposit)),
        owedWithdrawal: s(owed),
        ...{ deposited: s(flows.deposited), withdrawn: s(flows.withdrawn), queuedValue: "0" },
        result: s(value(navInstant) + flows.withdrawn - flows.deposited),
        transferred: false,
      },
      queuedRequests: [],
      relaysToday: relaysByOwner.get(p.account.toLowerCase()) ?? 0,
    };
    return res;
  }

  /** What the pool's events say about an account: M5a's `deposited` and `withdrawn` (instant withdrawals only here). */
  async function lpFlows(pool: Address, account: Address) {
    const range = { address: pool, abi: housePoolAbi, fromBlock: 0n } as const;
    const [ins, outs] = await Promise.all([
      client.getContractEvents({ ...range, eventName: "Deposit" }),
      client.getContractEvents({ ...range, eventName: "WithdrawInstant" }),
    ]);
    const same = (a: unknown) => String(a).toLowerCase() === account.toLowerCase();
    return {
      deposited: ins
        .filter((l) => same((l.args as { receiver?: string }).receiver))
        .reduce((n, l) => n + ((l.args as { assets?: bigint }).assets ?? 0n), 0n),
      withdrawn: outs
        .filter((l) => same(l.topics[1] ? `0x${l.topics[1].slice(26)}` : ""))
        .reduce((n, l) => n + ((l.args as { assets?: bigint }).assets ?? 0n), 0n),
    };
  }

  let firstPerShare: { since: number; instant: bigint; deposit: bigint } | null = null;

  async function poolOf(): Promise<Pool> {
    const { pool } = await core();
    const b = await head();
    const at = b.number;
    const r = <T>(fn: string) => read<T>(pool, housePoolAbi, fn, [], at);
    const [
      freeCash,
      reserved,
      navInstant,
      navDeposit,
      supply,
      limits,
      qHead,
      qTail,
      queued,
      estimate,
      owedTotal,
      depositor,
      cap,
      minRequest,
    ] = await Promise.all([
      r<bigint>("freeCash"),
      r<bigint>("reserved"),
      r<bigint>("navInstant"),
      r<bigint>("navDeposit"),
      r<bigint>("totalSupply"),
      r<readonly [number, number, number]>("limits"),
      r<bigint>("queueHead"),
      r<bigint>("queueTail"),
      r<bigint>("queuedShares"),
      r<bigint>("queuedAssetsEstimate"),
      r<bigint>("owedTotal"),
      r<Address>("depositor"),
      r<bigint>("depositCap"),
      r<bigint>("MIN_REQUEST"),
    ]);
    const markets = await allMarkets();
    const budgets = markets.reduce((sum, m) => sum + BigInt(m.budget), 0n);
    const per = (nav: bigint) => (supply === 0n ? null : (nav * 1_000_000n) / supply);
    const instant = per(navInstant);
    const deposit = per(navDeposit);
    if (firstPerShare === null && instant !== null && deposit !== null)
      firstPerShare = { since: b.ts, instant, deposit };
    const bps = (before: bigint, now: bigint) =>
      before === 0n ? null : Number(((now - before) * 10_000n) / before);
    const sinceStart: PoolChange | null =
      firstPerShare && instant !== null && deposit !== null
        ? {
            since: firstPerShare.since,
            navPerShareInstant: {
              before: s(firstPerShare.instant),
              now: s(instant),
              changeBps: bps(firstPerShare.instant, instant),
            },
            navPerShareDeposit: {
              before: s(firstPerShare.deposit),
              now: s(deposit),
              changeBps: bps(firstPerShare.deposit, deposit),
            },
          }
        : null;
    const entry = poolMath.depositQuote(
      { totalSupply: supply, navInstant, navDeposit },
      100_000_000n,
    );
    const res: Pool = {
      block: Number(at),
      freeCash: s(freeCash),
      reserved: s(reserved),
      navInstant: s(navInstant),
      navDeposit: s(navDeposit),
      totalSupply: s(supply),
      navPerShareInstant: instant === null ? null : s(instant),
      navPerShareDeposit: deposit === null ? null : s(deposit),
      limits: { maxBudgetBps: limits[0], maxReservedBps: limits[1], exitFeeBps: limits[2] },
      queue: {
        head: s(qHead),
        length: s(qTail - qHead),
        queuedShares: s(queued),
        estimate: s(estimate),
        owedTotal: s(owedTotal),
        minRequest: s(minRequest),
      },
      deposits: {
        status: cap === 0n ? "closed" : cap <= navDeposit ? "full" : "open",
        cap: s(cap),
        room: s(cap > navDeposit ? cap - navDeposit : 0n),
        min: s(poolCopy.MIN_DEPOSIT),
        freezeFrom: null,
        reopensAfter: null,
        dayBudget: s(budgets),
        entry: {
          assets: "100000000",
          worth: s(entry.worth),
          costBps: entry.costBps,
          fair: entry.fair,
        },
      },
      sharePrice: {
        launch: firstPerShare ? s(firstPerShare.instant) : null,
        launchAt: firstPerShare?.since ?? null,
        now: instant === null ? null : s(instant),
        changeBps: firstPerShare && instant !== null ? bps(firstPerShare.instant, instant) : null,
        note: "",
      },
      disclosure: poolCopy.poolDisclosure({
        dayBudget: budgets,
        maxReservedBps: limits[1],
        delaySeconds: 0,
        exitFeeCapBps: 100,
        reservedCapBps: 5_000,
        minRequest,
      }),
      changes: {
        days7: null,
        days30: null,
        sinceStart,
        note: "past changes over the stated windows; not annualised and not a forecast",
      },
      poolReturn: {
        sinceLaunch: null,
        days7: null,
        days30: null,
        note: "measured between two moments when every traded market was settled; not annualised and not a forecast",
      },
      // The stub's chain lists one day.
      dayLoss: { date, markets: markets.length, budget: s(budgets) },
      funding: { depositor, note: poolCopy.POOL_FUNDING },
      // DeployLocal's timelock has no delay.
      timelock: { minDelaySeconds: 0 },
    };
    return res;
  }

  // ---------------------------------------------------------------- fixtures

  // M5a procs/status.ts, with the stub's own values (no casts: every field is typed here).
  function status(h: number, ts: number): Status {
    const nvda: StatusSettlement = {
      token: getAddress(o.tokens.NVDA ?? zeroAddress),
      tokenIsView: false,
      stockToken: getAddress(o.tokens.NVDA ?? zeroAddress),
      ticker: "NVDA",
      date,
      roundAgeAtBellSec: 600,
      final: true,
      dayVoid: "NONE",
      proofLevel: 1,
      verifyOk: true,
      recomputeMatches: true,
      marketsFinal: true,
      flagsRead: false,
    };
    const res: Status = {
      health: "ok",
      indexer: {
        cursor: h,
        heads: { primary: h, secondary: null },
        lagBlocks: 0,
        lagSeconds: 0,
        lastReconcile: ts,
        lastMonitor: ts,
        monitorAgeSeconds: 9,
        timelockWatchAgeSeconds: 6,
        schemaVersion: 4,
        halted: null,
      },
      alerts: {
        open: [],
        resolved7d: [
          {
            key: "indexerBehind",
            code: "indexerBehind",
            severity: "warn",
            source: "indexer",
            since: ts - 900,
            lastSeen: ts - 600,
            count: 3,
            resolvedAt: ts - 300,
          },
        ],
      },
      settlement: [nvda],
      usdg: { mode: "eip3009", at: ts, domain: true, probe: "ok" },
      relay: {
        enabled: state.relayEnabled,
        paused: false,
        today: { trades: relaySeq, feeWei: "0" },
        caps: {
          perAccount: RELAY_CAP,
          perConnection: 100,
          trades: 500,
          gasWei: "1000000000000000000",
          maxGasPerTrade: "600000",
        },
        minGross: String(MIN_GROSS),
      },
      geofence: { mode: "header" },
      builds: { indexer: null, api: "stub" },
    };
    return res;
  }

  // M5a procs/stats.ts before launch: no launch date, so every threshold is PRE_LAUNCH.
  function stats(): Stats {
    const res: Stats = {
      phase: "pre-launch",
      from: date,
      value: { uniqueWallets: 0, cumulativeVolume: "0", activeMarkets7dAvg: 0 },
      thresholds: [],
      thresholdsNote: THRESHOLDS_NOTE,
      activeMarketsByDay: [{ date, active: 0 }],
      safety: {
        dayVoidRate: [],
        threeDayRule: false,
        voidLossWindows: [],
        alerts: {},
        recomputeMismatches: 0,
      },
    };
    return res;
  }

  // ---------------------------------------------------------------- HTTP

  const meta = (h: number): Meta => ({
    apiVersion: "1",
    chainId: CHAIN_ID,
    indexedBlock: h,
    headBlock: h,
  });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...CORS, "content-type": "application/json" },
    });
  const ok = <T>(data: T, h: number) => {
    const body: Envelope<T> = { data, meta: meta(h) };
    return json(body);
  };
  const fail = (code: ErrorCode, message: string, details?: Record<string, unknown>) => {
    const body: ErrorBody = { error: { code, message, ...(details ? { details } : {}) } };
    return json(body, STATUS_OF[code] ?? 500);
  };
  const body = async <T>(req: Request): Promise<T> => {
    try {
      return (await req.json()) as T;
    } catch {
      throw new HttpError("BAD_REQUEST", "body must be JSON");
    }
  };

  async function route(req: Request, url: URL, server: Server<unknown>): Promise<Response> {
    const p = url.pathname.replace(/\/+$/, "");
    const q = url.searchParams;
    const h = Number(await client.getBlockNumber({ cacheTime: 0 }));
    const parts = p.split("/").filter(Boolean);

    if (req.method === "POST" && p === "/__control") {
      if (!LOOPBACK.has(server.requestIP(req)?.address ?? ""))
        return fail("NOT_FOUND", "not found");
      const b = await body<Partial<StubState>>(req);
      if (typeof b.geoBlocked === "boolean") state.geoBlocked = b.geoBlocked;
      if (typeof b.relayEnabled === "boolean") state.relayEnabled = b.relayEnabled;
      if (b.relayRefuse !== undefined) state.relayRefuse = b.relayRefuse;
      return json({ ...state });
    }
    if (parts[0] !== "v1") return fail("NOT_FOUND", "not found");
    const r = parts.slice(1);

    if (req.method === "GET") {
      if (r.length === 1 && r[0] === "geo") {
        const g: Geo = {
          country: state.geoBlocked ? "FR" : null,
          region: null,
          blocked: state.geoBlocked,
          reason: state.geoBlocked ? "country" : null,
          mode: "header",
          scope: ["trades.build for buys", "trades.relay", "pool.build for deposits"],
          open: "Reads, quotes, sells, claims, pool withdrawals, intent lookups and the stream stay open everywhere, so a position can always be exited.",
          note: "This is a mitigation, not a defence: the contracts cannot be geofenced and anyone can call them directly.",
        };
        return ok(g, h);
      }
      if (r.length === 1 && r[0] === "status") return ok(status(h, (await head()).ts), h);
      if (r.length === 1 && r[0] === "stats") return ok(stats(), h);
      if (r.length === 1 && r[0] === "markets") {
        const list = (await allMarkets()).filter(
          (m) =>
            (!q.get("state") || m.state === q.get("state")) &&
            (!q.get("ticker") || m.ticker === q.get("ticker")?.toUpperCase()) &&
            (!q.get("kind") || m.kind === q.get("kind")) &&
            (!q.get("date") || m.date === q.get("date")),
        );
        const page: Paged<ApiMarket> = { data: list, nextCursor: null, meta: meta(h) };
        return json(page);
      }
      if (r[0] === "markets" && r.length === 2) {
        const l = await findListed(r[1] as string);
        const b = await head();
        const m = await buildMarket(l, await tradeLogs([l.address], 0n));
        const [st, prices] = await Promise.all([
          read<number>(l.address, lMSRMarketAbi, "state", [], b.number),
          read<readonly bigint[]>(l.address, lMSRMarketAbi, "prices", [], b.number),
        ]);
        const d: ApiMarketDetail = {
          ...m,
          live: {
            block: Number(b.number),
            state: STATES[st] as MarketState,
            pricesWad: prices.map(s),
          },
        };
        return ok(d, Number(b.number));
      }
      if (r[0] === "markets" && r.length === 3 && r[2] === "quote") {
        const l = await findListed(r[1] as string);
        const side = q.get("side") === "sell" ? "sell" : "buy";
        const shares = q.get("shares") ?? "";
        if (!/^\d+$/.test(shares)) throw new HttpError("BAD_REQUEST", "bad shares");
        const acc = q.get("account");
        if (acc && !isAddress(acc)) throw new HttpError("BAD_REQUEST", "bad account");
        const qt = await quote(
          l,
          side,
          Number(q.get("outcome")),
          BigInt(shares),
          acc ? getAddress(acc) : null,
        );
        return ok(qt, qt.block);
      }
      if (r[0] === "markets" && r.length === 3 && r[2] === "history") {
        const l = await findListed(r[1] as string);
        const cfg = await cfgOf(l.address);
        const to = Number(q.get("to") ?? (await head()).ts);
        const empty: History = {
          interval: (q.get("interval") ?? "1m") as History["interval"],
          outcomes: cfg.n,
          from: Number(q.get("from") ?? to - 60 * 2_000),
          to,
          truncated: false,
          points: [],
        };
        return ok(empty, h);
      }
      if (r[0] === "markets" && r.length === 3 && r[2] === "trades") {
        const l = await findListed(r[1] as string);
        const logs = await tradeLogs([l.address], 0n);
        const trades: ApiTrade[] = [];
        for (const x of logs) trades.push(await tradeOf(x));
        trades.sort((a, b) => b.block - a.block || b.logIndex - a.logIndex);
        const page: Paged<ApiTrade> = { data: trades, nextCursor: null, meta: meta(h) };
        return json(page);
      }
      if (r[0] === "intents" && r.length === 2) return ok(await intentStatus(r[1] as string), h);
      if (r[0] === "positions" && r.length === 2) return ok(await positions(r[1] as string), h);
      if (r[0] === "accounts" && r.length === 2) return ok(await accountOf(r[1] as string), h);
      if (r.length === 1 && r[0] === "pool") {
        const pool = await poolOf();
        return ok(pool, pool.block);
      }
      if (r[0] === "builders" && r.length === 2) {
        if (!isAddress(r[1] as string)) throw new HttpError("BAD_REQUEST", "bad address");
        const b: BuilderInfo = {
          builder: getAddress(r[1] as string),
          accruals: [],
          claimable: [],
          call: null,
        };
        return ok(b, h);
      }
      if (r[0] === "settlements" && r.length === 3) {
        const stored = JSON.parse(readFileSync(o.settlementPath, "utf8")) as Settlement;
        const bundle = { ...stored, tokenIsView: false, stockToken: stored.token };
        if (bundle.ticker !== (r[1] as string).toUpperCase() || bundle.date !== r[2])
          throw new HttpError("NOT_FOUND", "no settlement record");
        return ok(bundle, h);
      }
    }
    if (req.method === "POST") {
      if (r.length === 2 && r[0] === "trades" && r[1] === "build")
        return ok(await build(await body<BuildRequest>(req)), h);
      if (r.length === 2 && r[0] === "trades" && r[1] === "relay")
        return ok(await relay(await body(req)), h);
      if (r.length === 1 && r[0] === "keys") {
        const key = `cls_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
        const k: KeyCreated = {
          key,
          prefix: key.slice(0, 8),
          note: "Shown once. Send it as Authorization: Bearer <key>.",
        };
        return ok(k, h);
      }
      if (r.length === 2 && r[0] === "keys" && r[1] === "link") {
        const b = await body<{ account?: string; issuedAt?: number }>(req);
        if (!b.account || !isAddress(b.account) || typeof b.issuedAt !== "number")
          throw new HttpError("BAD_REQUEST", "account and issuedAt required");
        const linked: KeyLinked = {
          account: getAddress(b.account),
          tier: 0,
          expiresAt: b.issuedAt + 30 * 86_400,
        };
        return ok(linked, h);
      }
    }
    return fail("NOT_FOUND", "not found");
  }

  async function tradeOf(x: TradeLog): Promise<ApiTrade> {
    const t: ApiTrade = {
      block: Number(x.blockNumber),
      ts: await blockTs(x.blockNumber),
      tx: x.transactionHash,
      logIndex: x.logIndex,
      owner: getAddress(x.args.owner ?? zeroAddress),
      outcome: x.args.outcome ?? 0,
      side: x.args.isBuy ? "BUY" : "SELL",
      shares: s(x.args.shares ?? 0n),
      gross: s(x.args.gross ?? 0n),
      fee: s(x.args.fee ?? 0n),
      builder: x.args.builder && x.args.builder !== zeroAddress ? getAddress(x.args.builder) : null,
      pricesWad: (x.args.pricesWad ?? []).map(s),
    };
    return t;
  }

  // ---------------------------------------------------------------- stream

  const sockets = new Set<Socket>();
  const sendTo = (channel: string, m: StreamMessage) => {
    const text = JSON.stringify(m);
    for (const ws of sockets) if (ws.data.channels.has(channel)) ws.send(text);
  };
  let lastBlock: bigint | null = null;
  let polling = false;
  const poll = async () => {
    if (polling || sockets.size === 0) return;
    polling = true;
    try {
      const h = await client.getBlockNumber({ cacheTime: 0 });
      if (lastBlock === null) lastBlock = h;
      if (h <= lastBlock) return;
      const logs = await tradeLogs(
        (await listed()).map((l) => l.address),
        lastBlock + 1n,
        h,
      );
      lastBlock = h;
      for (const x of logs) {
        const { side, ...t } = await tradeOf(x);
        const market = getAddress(x.address);
        const key = market.toLowerCase();
        // The stream's trade message keeps isBuy (M5a notify.ts TradeMsg); REST sends side.
        sendTo(`trades:${key}`, { type: "trade", market, ...t, isBuy: side === "BUY" });
        sendTo(`prices:${key}`, {
          type: "prices",
          market,
          block: t.block,
          ts: t.ts,
          pricesWad: t.pricesWad,
        });
      }
    } catch (e) {
      console.error("stub stream poll:", (e as Error).message);
    } finally {
      polling = false;
    }
  };
  const pollTimer = setInterval(() => void poll(), 1_000);
  const beatTimer = setInterval(() => {
    void client.getBlockNumber({ cacheTime: 0 }).then(
      (n) => {
        const text = JSON.stringify({
          type: "heartbeat",
          indexedBlock: Number(n),
          headBlock: Number(n),
        } satisfies StreamMessage);
        for (const ws of sockets) ws.send(text);
      },
      () => {},
    );
  }, 15_000);

  const server = Bun.serve<{ channels: Set<string> }>({
    hostname: "127.0.0.1",
    port: o.port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (url.pathname === "/v1/stream") {
        const offered = (req.headers.get("sec-websocket-protocol") ?? "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
        const data = { channels: new Set<string>() };
        // Echo the protocol the client offers (the stream client offers closari.v1 with an API key).
        const upgraded = offered.includes("closari.v1")
          ? srv.upgrade(req, {
              headers: new Headers({ "Sec-WebSocket-Protocol": "closari.v1" }),
              data,
            })
          : srv.upgrade(req, { data });
        if (upgraded) return undefined;
        return fail("BAD_REQUEST", "websocket upgrade expected");
      }
      try {
        return await route(req, url, srv);
      } catch (e) {
        if (e instanceof HttpError) return fail(e.code, e.message, e.details);
        console.error("stub api:", req.method, url.pathname, e);
        return fail("INTERNAL", "internal error");
      }
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
      },
      message(ws, raw) {
        let m: { op?: unknown; channels?: unknown };
        try {
          m = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!Array.isArray(m.channels)) return;
        const norm = (c: string) => {
          const i = c.indexOf(":");
          return i < 0 ? c : `${c.slice(0, i)}:${c.slice(i + 1).toLowerCase()}`;
        };
        for (const c of m.channels) {
          if (typeof c !== "string") continue;
          if (m.op === "subscribe") ws.data.channels.add(norm(c));
          else if (m.op === "unsubscribe") ws.data.channels.delete(norm(c));
        }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    state,
    stop() {
      clearInterval(pollTimer);
      clearInterval(beatTimer);
      server.stop(true);
    },
  };
}
