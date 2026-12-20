import { feeRouterAbi, housePoolAbi, iLMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import { type Logger, type ServiceContracts, safeErrorText } from "@closari/service";
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  type PublicClient,
  parseAbi,
} from "viem";

/** `available: false`: the factory's dayInfo could not be read (a zero struct for a listed day); every field except
 *  `markets` is then null and the row is stored flagged, not as zeros. */
export type DayInfoRead = {
  available: boolean;
  createdTs: number | null;
  openTs: number | null;
  closeTs: number | null;
  pythId: Hex | null;
  clFeed: Address | null;
  multiplierSnapshot: bigint | null;
  refPrice8: bigint | null;
  markets: Address[];
};
export type MarketConfigRead = {
  token: Address;
  dayId: number;
  kind: number;
  n: number;
  edges: bigint[];
  createdTs: number;
  openTs: number;
  haltTs: number;
  closeTs: number;
  multiplierSnapshot: bigint;
  bWad: bigint;
  budget: bigint;
  priorWad: bigint[];
  baseFeeBps: number;
  rampMaxBps: number;
};
/** `available: false`: requests(id) is gone (processed and deleted) and every field is null. */
export type RequestRead = {
  available: boolean;
  owner: Address | null;
  requestedAt: number | null;
  receiver: Address | null;
  shares: bigint | null;
};
export type PoolSnap = {
  freeCash: bigint;
  reserved: bigint;
  navInstant: bigint;
  navDeposit: bigint;
  totalSupply: bigint;
  queuedShares: bigint;
  owedTotal: bigint;
  sumWorst: bigint;
  sumBest: bigint;
  tradedLive: bigint;
};
export type TxRead = { from: Address; to: Address | null; input: Hex; value: bigint };
/** `error` is set by the call tracer on a frame that reverted or failed: its state changes (and its subtree) did not happen. */
export type CallFrame = {
  from: Address;
  to?: Address;
  input: Hex;
  error?: string;
  calls?: CallFrame[];
};

export type Reader = {
  block(n: bigint): Promise<{ hash: Hex; timestamp: number }>;
  dayInfo(token: Address, dayId: number, block: bigint): Promise<DayInfoRead>;
  marketConfig(market: Address, block: bigint): Promise<MarketConfigRead>;
  symbol(token: Address): Promise<string | null>;
  request(id: bigint, block: bigint): Promise<RequestRead>;
  builderClaimed(builder: Address, market: Address, block: bigint): Promise<boolean>;
  claimable(market: Address, account: Address, block: bigint): Promise<bigint>;
  shares(market: Address, owner: Address, outcome: number, block: bigint): Promise<bigint>;
  /** null when the RPC cannot serve state that old (spec D18): the snapshot is stored as missing. */
  poolSnapshot(block: bigint): Promise<PoolSnap | null>;
  tx(hash: Hex): Promise<TxRead>;
  receipt(hash: Hex): Promise<{ gasUsed: bigint }>;
  /** debug_traceTransaction with the call tracer; null when the RPC does not offer it. */
  trace(hash: Hex): Promise<CallFrame | null>;
  updateFee(updateData: readonly Hex[], block: bigint): Promise<bigint>;
};

/** The node no longer keeps state that old: only then may a read be answered from the head. */
const STATE_PRUNED =
  /missing trie node|historical state|state (is )?not available|pruned|old data not available/i;

export function isStateUnavailable(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  return (
    e.walk((x) => x instanceof BaseError && STATE_PRUNED.test(`${x.shortMessage} ${x.details}`)) !==
    null
  );
}

const TRACE_UNSUPPORTED =
  /method .*(not (found|supported|available|allowed)|disabled)|does not exist|unsupported method|method not found/i;
/** An RPC that does not offer debug_traceTransaction (method not found or supported, a disabled namespace, or state
 *  too old to trace). Anything else (a timeout, a 429, a 5xx, a dropped connection) is transient and must be thrown. */
export function isTraceUnsupported(e: unknown): boolean {
  if (isStateUnavailable(e)) return true;
  if (!(e instanceof BaseError)) return false;
  return (
    e.walk((x) => {
      const o = x as { code?: unknown; status?: unknown };
      if (o.code === -32601 || o.code === -32004) return true;
      if (o.status === 404 || o.status === 405 || o.status === 501) return true;
      return x instanceof BaseError && TRACE_UNSUPPORTED.test(`${x.shortMessage} ${x.details}`);
    }) !== null
  );
}

const isRevert = (e: unknown): boolean =>
  e instanceof BaseError &&
  e.walk(
    (x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError,
  ) !== null;

const symbolAbi = parseAbi(["function symbol() view returns (string)"]);
const pythFeeAbi = parseAbi(["function getUpdateFee(bytes[] updateData) view returns (uint256)"]);

export function chainReader(client: PublicClient, c: ServiceContracts, log: Logger): Reader {
  /** Reads at `block`. Only a node that has pruned that state answers at the head instead (logged); a node that has
   *  not reached the block yet (header not found, unknown block) throws, and the page is retried. */
  const at = async <T>(what: string, block: bigint, f: (b?: bigint) => Promise<T>): Promise<T> => {
    try {
      return await f(block);
    } catch (e) {
      if (!isStateUnavailable(e)) throw e;
      log("warn", "historical read served at the head", { what, block, error: safeErrorText(e) });
      return f(undefined);
    }
  };
  const read = <T>(
    address: Address,
    abi: unknown,
    functionName: string,
    args: unknown[],
    blockNumber?: bigint,
  ) =>
    client.readContract({ address, abi, functionName, args, blockNumber } as never) as Promise<T>;

  return {
    async block(n) {
      const b = await client.getBlock({ blockNumber: n });
      return { hash: b.hash as Hex, timestamp: Number(b.timestamp) };
    },
    async dayInfo(token, dayId, block) {
      const d = await at("dayInfo", block, (b) =>
        read<{
          createdTs: bigint;
          openTs: bigint;
          closeTs: bigint;
          pythId: Hex;
          clFeed: Address;
          multiplierSnapshot: bigint;
          refPrice8: bigint;
          markets: readonly Address[];
        }>(c.factory, marketFactoryAbi, "dayInfo", [token, dayId], b),
      );
      const markets = [...d.markets];
      if (d.createdTs === 0n)
        return {
          available: false,
          createdTs: null,
          openTs: null,
          closeTs: null,
          pythId: null,
          clFeed: null,
          multiplierSnapshot: null,
          refPrice8: null,
          markets,
        };
      return {
        available: true,
        createdTs: Number(d.createdTs),
        openTs: Number(d.openTs),
        closeTs: Number(d.closeTs),
        pythId: d.pythId,
        clFeed: d.clFeed,
        multiplierSnapshot: d.multiplierSnapshot,
        refPrice8: d.refPrice8,
        markets,
      };
    },
    async marketConfig(market, block) {
      const k = await at("config", block, (b) =>
        read<{
          token: Address;
          dayId: number;
          kind: number;
          n: number;
          edges: readonly bigint[];
          createdTs: bigint;
          openTs: bigint;
          haltTs: bigint;
          closeTs: bigint;
          multiplierSnapshot: bigint;
          bWad: bigint;
          budget: bigint;
          priorWad: readonly bigint[];
          baseFeeBps: number;
          rampMaxBps: number;
        }>(market, iLMSRMarketAbi, "config", [], b),
      );
      return {
        token: k.token,
        dayId: Number(k.dayId),
        kind: Number(k.kind),
        n: Number(k.n),
        edges: [...k.edges],
        createdTs: Number(k.createdTs),
        openTs: Number(k.openTs),
        haltTs: Number(k.haltTs),
        closeTs: Number(k.closeTs),
        multiplierSnapshot: k.multiplierSnapshot,
        bWad: k.bWad,
        budget: BigInt(k.budget),
        priorWad: [...k.priorWad],
        baseFeeBps: Number(k.baseFeeBps),
        rampMaxBps: Number(k.rampMaxBps),
      };
    },
    async symbol(token) {
      try {
        return await read<string>(token, symbolAbi, "symbol", []);
      } catch (e) {
        // A token with no symbol() (a revert, or empty return data) has none; a network or node error is not that.
        if (isRevert(e)) return null;
        throw e;
      }
    },
    async request(id, block) {
      const r = await at("requests", block, (b) =>
        read<readonly [Address, bigint, Address, bigint]>(
          c.pool,
          housePoolAbi,
          "requests",
          [id],
          b,
        ),
      );
      // A processed request is deleted: the getter then returns zeros, which are not the request.
      if (BigInt(r[0]) === 0n)
        return { available: false, owner: null, requestedAt: null, receiver: null, shares: null };
      return {
        available: true,
        owner: r[0],
        requestedAt: Number(r[1]),
        receiver: r[2],
        shares: r[3],
      };
    },
    builderClaimed: (builder, market, block) =>
      at("builderClaimed", block, (b) =>
        read<boolean>(c.router, feeRouterAbi, "builderClaimed", [builder, market], b),
      ),
    claimable: (market, account, block) =>
      at("claimable", block, (b) =>
        read<bigint>(market, iLMSRMarketAbi, "claimable", [account], b),
      ),
    shares: (market, owner, outcome, block) =>
      at("shares", block, (b) =>
        read<bigint>(market, iLMSRMarketAbi, "shares", [owner, outcome], b),
      ),
    async poolSnapshot(block) {
      const names = [
        "freeCash",
        "reserved",
        "navInstant",
        "navDeposit",
        "totalSupply",
        "queuedShares",
        "owedTotal",
        "sumWorst",
        "sumBest",
        "tradedLiveMarkets",
      ] as const;
      try {
        const v = await Promise.all(
          names.map((n) => read<bigint>(c.pool, housePoolAbi, n, [], block)),
        );
        const [
          freeCash,
          reserved,
          navInstant,
          navDeposit,
          totalSupply,
          queuedShares,
          owedTotal,
          sumWorst,
          sumBest,
          tradedLive,
        ] = v as bigint[];
        return {
          freeCash,
          reserved,
          navInstant,
          navDeposit,
          totalSupply,
          queuedShares,
          owedTotal,
          sumWorst,
          sumBest,
          tradedLive,
        } as PoolSnap;
      } catch (e) {
        if (isStateUnavailable(e)) return null;
        throw e;
      }
    },
    async tx(hash) {
      const t = await client.getTransaction({ hash });
      return { from: t.from, to: t.to ?? null, input: t.input, value: t.value };
    },
    async receipt(hash) {
      const r = await client.getTransactionReceipt({ hash });
      return { gasUsed: r.gasUsed };
    },
    async trace(hash) {
      try {
        return (await client.request({
          method: "debug_traceTransaction" as never,
          params: [hash, { tracer: "callTracer" }] as never,
        })) as CallFrame;
      } catch (e) {
        if (isTraceUnsupported(e)) return null;
        throw e;
      }
    },
    updateFee: (updateData, block) =>
      at("getUpdateFee", block, (b) =>
        read<bigint>(c.pyth, pythFeeAbi, "getUpdateFee", [updateData], b),
      ),
  };
}

/** Per-page memo: the prefetch pass does the RPC reads, the write pass gets the same answers without the network. */
export function memoReader(r: Reader): Reader {
  const memo = new Map<string, Promise<unknown>>();
  const wrap =
    <A extends unknown[], R>(name: string, f: (...a: A) => Promise<R>) =>
    (...a: A): Promise<R> => {
      const k = `${name}:${JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? `${v}n` : v))}`;
      let p = memo.get(k) as Promise<R> | undefined;
      if (!p) {
        p = f(...a);
        memo.set(k, p);
        p.catch(() => memo.delete(k));
      }
      return p;
    };
  return {
    block: wrap("block", r.block),
    dayInfo: wrap("dayInfo", r.dayInfo),
    marketConfig: wrap("marketConfig", r.marketConfig),
    symbol: wrap("symbol", r.symbol),
    request: wrap("request", r.request),
    builderClaimed: wrap("builderClaimed", r.builderClaimed),
    claimable: wrap("claimable", r.claimable),
    shares: wrap("shares", r.shares),
    poolSnapshot: wrap("poolSnapshot", r.poolSnapshot),
    tx: wrap("tx", r.tx),
    receipt: wrap("receipt", r.receipt),
    trace: wrap("trace", r.trace),
    updateFee: wrap("updateFee", r.updateFee),
  };
}
