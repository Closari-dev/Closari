import { calendar } from "@closari/core";
import {
  type Abi,
  type AbiEvent,
  type AbiFunction,
  type AbiParameter,
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  type Hex,
  numberToHex,
  parseTransaction,
  zeroAddress,
} from "viem";
import {
  aggregatorAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "../../src/abis.ts";
import { addr, CLOSE, D, ROUND, T1 } from "./fixtures.ts";

const FEED = addr(0xfeed);
const MARKET = addr(0x1000);
export const FACTORY = addr(0xf0);
const C = {
  calendar: addr(0xf1),
  allowList: addr(0xf2),
  pool: addr(0xf3),
  oracle: addr(0xf4),
  router: addr(0xf5),
};
const ABIS: Record<string, Abi> = {
  [FACTORY]: marketFactoryAbi,
  [C.calendar]: exchangeCalendarAbi,
  [C.allowList]: stockTokenAllowListAbi,
  [C.pool]: housePoolAbi,
  [C.oracle]: settlementOracleAbi,
  [C.router]: feeRouterAbi,
  [FEED]: aggregatorAbi,
  [MARKET]: iLMSRMarketAbi,
};
/** The block at closeTs − GENESIS is number 0; one block a second. */
const GENESIS = CLOSE - 10_000;
const HASH = `0x${"22".repeat(32)}`;

/** A value of the parameter's type: `v` where it is given, zeros elsewhere. */
function fill(p: AbiParameter, v: unknown): unknown {
  if (p.type === "tuple") {
    const given = (v ?? {}) as Record<string, unknown>;
    const parts = (p as { components: readonly AbiParameter[] }).components;
    return Object.fromEntries(parts.map((c) => [c.name, fill(c, given[c.name ?? ""])]));
  }
  if (v !== undefined) return v;
  if (p.type.endsWith("]")) return [];
  if (p.type === "bool") return false;
  return p.type === "address" ? zeroAddress : 0n;
}
const encode = (params: readonly AbiParameter[], values: readonly unknown[]): Hex =>
  encodeAbiParameters(
    params,
    params.map((p, i) => fill(p, values[i])),
  );

export type RpcError = { code: number; message: string };
type Request = { id: number; method: string; params: unknown[] };

/** A chain for the real keeper: JSON-RPC on a free local port, so the real clients, discovery, snapshot, planner,
 *  executor and monitor run against it. It holds one token whose day D has one market; the oracle, the market and the
 *  pool change state when the keeper's transactions arrive. A test sets the block time (`now`, seconds after the
 *  bell) and the error a method answers with (`fail`). */
export class StubChain {
  now = 0;
  chainId = 31337;
  fail: Record<string, RpcError | undefined> = {};
  /** Every transaction the node accepted, and every one it refused, by its time and function. */
  sent: { at: number; call: string }[] = [];
  refused: { at: number; call: string }[] = [];

  private listed = true;
  private close = { final_: false, roundId: 0n, price8: 0n, dayVoid: 0 };
  private market = { state: 0, live: true };
  private listedDays = new Set([D]);
  private readonly logs: { block: bigint; address: Address; topics: Hex[]; data: Hex }[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = (await req.json()) as Request | Request[];
      return Response.json(Array.isArray(body) ? body.map((r) => this.reply(r)) : this.reply(body));
    },
  });

  constructor() {
    this.setListed(true, 1n);
    this.log(2n, FACTORY, marketFactoryAbi, "DayListed", {
      token: T1,
      dayId: D,
      markets: [MARKET],
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  /** StockTokenAllowList.setAsset(token, { …, listed }): the flag and its AssetSet event. */
  setListed(listed: boolean, block = this.block()): void {
    this.listed = listed;
    this.log(block, C.allowList, stockTokenAllowListAbi, "AssetSet", {
      token: T1,
      asset: { clFeed: FEED, listed },
    });
  }

  private block(): bigint {
    return BigInt(CLOSE + this.now - GENESIS);
  }

  private log(
    block: bigint,
    address: Address,
    abi: Abi,
    eventName: string,
    args: Record<string, unknown>,
  ): void {
    const { inputs } = getAbiItem({ abi, name: eventName }) as AbiEvent;
    const data = inputs.filter((i) => !i.indexed);
    this.logs.push({
      block,
      address,
      topics: encodeEventTopics({ abi, eventName, args } as never) as Hex[],
      data: encode(
        data,
        data.map((i) => args[i.name ?? ""]),
      ),
    });
  }

  private reply({ id, method, params }: Request): unknown {
    const error = this.fail[method];
    if (method === "eth_sendRawTransaction") {
      const tx = parseTransaction(params[0] as Hex);
      const call = this.decode(tx.to as Address, tx.data as Hex).functionName;
      (error ? this.refused : this.sent).push({ at: this.now, call });
      if (!error) this.apply(call);
    }
    if (error) return { jsonrpc: "2.0", id, error };
    const result = this.result(method, params);
    return result === undefined
      ? { jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } }
      : { jsonrpc: "2.0", id, result };
  }

  private result(method: string, params: unknown[]): unknown {
    const number = numberToHex(this.block());
    switch (method) {
      case "eth_chainId":
        return numberToHex(this.chainId);
      case "eth_blockNumber":
        return number;
      case "eth_getBlockByNumber":
        return {
          number,
          hash: HASH,
          timestamp: numberToHex(CLOSE + this.now),
          baseFeePerGas: "0x1",
          transactions: [],
        };
      case "eth_getBalance":
        return numberToHex(10n ** 18n);
      case "eth_getTransactionCount":
        return numberToHex(this.sent.length);
      case "eth_maxPriorityFeePerGas":
        return "0x0";
      case "eth_estimateGas":
        return "0x30000";
      case "eth_sendRawTransaction":
        return HASH;
      case "eth_getTransactionReceipt":
        return { status: "0x1", gasUsed: "0x20000", logs: [], blockNumber: number };
      case "eth_getLogs": {
        const { fromBlock, toBlock } = params[0] as { fromBlock: Hex; toBlock: Hex };
        return this.logs
          .filter((l) => l.block >= BigInt(fromBlock) && l.block <= BigInt(toBlock))
          .map(({ block, ...l }, i) => ({
            ...l,
            blockNumber: numberToHex(block),
            logIndex: numberToHex(i),
          }));
      }
      case "eth_call": {
        const { to, data } = params[0] as { to: Address; data: Hex };
        const { functionName, args = [] } = this.decode(to, data);
        const abi = this.abi(to);
        const { outputs } = getAbiItem({ abi, name: functionName }) as AbiFunction;
        const value = this.read(functionName, args);
        return encode(outputs, outputs.length === 1 ? [value] : ((value ?? []) as unknown[]));
      }
    }
  }

  private abi(to: Address): Abi {
    const abi = ABIS[to.toLowerCase()];
    if (!abi) throw new Error(`no contract at ${to}`);
    return abi;
  }

  private decode(to: Address, data: Hex): { functionName: string; args?: readonly unknown[] } {
    return decodeFunctionData({ abi: this.abi(to), data });
  }

  /** What the contracts answer; anything left out is zero. */
  private read(name: string, args: readonly unknown[]): unknown {
    switch (name) {
      case "calendar":
      case "allowList":
      case "pool":
      case "oracle":
      case "router":
        return C[name];
      case "session": {
        const s = calendar.sessionFor(calendar.isoOf(Number(args[0])));
        return { openTs: BigInt(s?.openTs ?? 0), closeTs: BigInt(s?.closeTs ?? 0) };
      }
      case "asset":
        return { clFeed: FEED, listed: this.listed };
      case "dayInfo": {
        const dayId = Number(args[1]);
        if (!this.listedDays.has(dayId)) return undefined;
        const s = calendar.sessionFor(calendar.isoOf(dayId));
        return {
          createdTs: 1n,
          openTs: BigInt(s?.openTs ?? 0),
          closeTs: BigInt(s?.closeTs ?? 0),
          clFeed: FEED,
          markets: dayId === D ? [MARKET] : [],
        };
      }
      case "closeResult":
        return Number(args[1]) === D ? this.close : undefined;
      case "config":
        return { haltTs: BigInt(CLOSE - 600) };
      case "state":
        return BigInt(this.market.state);
      case "marketInfo":
        return [0n, 0n, 0n, this.market.live, false];
      case "finalInfo":
        return [0n, BigInt(this.close.dayVoid)];
      // The feed's only round, 60 s before the bell.
      case "latestRoundData":
      case "getRoundData":
        return [ROUND_1, 18_812_000_000n, BigInt(CLOSE - 60), BigInt(CLOSE - 60), ROUND_1];
    }
  }

  /** What an accepted transaction changes. A test calls it for a transaction of somebody else. */
  apply(call: string): void {
    if (call === "settleClose")
      this.close = { final_: true, roundId: ROUND, price8: 18_812_000_000n, dayVoid: 0 };
    if (call === "voidExpired") this.close = { final_: true, roundId: 0n, price8: 0n, dayVoid: 6 };
    if (call === "settleMarkets") this.market.state = this.close.dayVoid ? 2 : 1;
    if (call === "sweep") this.market.live = false;
    if (call === "listDay") this.listedDays.add(D + 2);
  }
}
const ROUND_1 = (1n << 64n) | 1n;
