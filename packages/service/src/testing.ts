// For tests only: an RPC of a chain on which nothing has happened yet. It knows the addresses that the services read at their
// start; every other call answers zeros, and there is no event. Good enough for the real services to start and run.
import {
  chain,
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  stockViewAbi,
  stockViewsAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type AbiFunction,
  type AbiParameter,
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  getAbiItem,
  type Hex,
  numberToHex,
} from "viem";
import { launchViews, ORACLE_REGISTRY } from "./stock-token.ts";

export const contractAt = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
/** The view of the launch's stock number `i` for a test that plays chain 8453: the real one once core has it, `standIn` before.
 *  On that chain the services refuse every other view, and a test must not ask them to be less strict. */
export const liveView = (i: number, standIn: Address): Address =>
  chain.LAUNCH_STOCKS[i]?.view ?? standIn;
/** Every view that core has → the stock token behind it, as the chain answers; empty before the launch. */
export const coreStocks = (): Record<string, string> =>
  Object.fromEntries(
    launchViews().map(({ address, ticker }) => [
      address.toLowerCase(),
      chain.LAUNCH_STOCKS.find((s) => s.ticker === ticker)?.token as string,
    ]),
  );
/** The address that each of these getters answers, whoever is asked. */
const NAMED: Record<string, Address> = {
  calendar: contractAt(0xc1),
  allowList: contractAt(0xc2),
  pool: contractAt(0xc3),
  oracle: contractAt(0xc4),
  router: contractAt(0xc5),
  staking: contractAt(0xc6),
  USDG: contractAt(0xc7),
  token: contractAt(0xc8),
  timelock: contractAt(0xc9),
  BEACON: contractAt(0xca),
};
const ABI = [
  ...marketFactoryAbi,
  ...exchangeCalendarAbi,
  ...stockTokenAllowListAbi,
  ...settlementOracleAbi,
  ...housePoolAbi,
  ...feeRouterAbi,
  ...clsrStakingAbi,
  ...lMSRMarketAbi,
  ...timelock.timelockAbi,
  ...stockViewAbi,
  ...stockViewsAbi,
] as Abi;

export type FakeRpc = {
  url: string;
  chainId: number;
  /** The newest block and how many seconds ago it was made. */
  head: bigint;
  age: number;
  /** Seconds between two blocks; 0: `head` stays. */
  blockTime: number;
  balance: bigint;
  /** Whether there is code at any address, and whether old state is served. */
  deployed: boolean;
  archive: boolean;
  /** View (lower case) → the stock token behind it, for `token()`. */
  stocks: Record<string, string>;
  /** Whether the staking contract is deployed. On mainnet it comes long after the others. */
  staking: boolean;
  /** The most blocks that the provider's plan allows for one eth_getLogs; null: any. */
  logSpan: bigint | null;
  /** The node that answers for logs is so many blocks behind the head that the pool names. */
  behind: bigint;
  /** The most addresses in one request for logs, and none is refused; null: any, or none. */
  logAddresses: number | null;
  /** False: for a transaction that it does not know it asks for a token instead of answering null. */
  receipts: boolean;
  /** The most requests a second, each one in a batch counted; null: any. */
  perSecond: number | null;
  /** State older than so many blocks is forgotten; null: it is kept. */
  keeps: bigint | null;
  /** Blocks with an event that every filter finds. */
  events: bigint[];
  /** How often each method was asked. */
  count: Record<string, number>;
  /** Answer HTTP 500 with the request's path, as some providers do. */
  broken: boolean;
  /** Take requests and never answer. */
  hangs: boolean;
  /** Every method asked. */
  asked: Set<string>;
  stop(): void;
};

type Request = { id: number; method: string; params?: unknown[] };

/** A value of an ABI type that says "nothing". */
function zero(p: AbiParameter): unknown {
  const array = /^(.*)\[(\d*)\]$/.exec(p.type);
  if (array)
    return Array.from({ length: Number(array[2] || 0) }, () =>
      zero({ ...p, type: array[1] ?? "" }),
    );
  if (p.type === "tuple") {
    const parts = (p as { components?: AbiParameter[] }).components ?? [];
    return Object.fromEntries(parts.map((c) => [c.name, zero(c)]));
  }
  if (p.type === "bool") return false;
  if (p.type === "string") return "";
  if (p.type === "bytes") return "0x";
  if (p.type === "address") return contractAt(0);
  const bytes = /^bytes(\d+)$/.exec(p.type);
  return bytes ? `0x${"00".repeat(Number(bytes[1]))}` : 0n;
}
const hashOf = (n: bigint) => `0x${(n + 1n).toString(16).padStart(64, "0")}`;

class Refusal extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** `path`: what stands behind the host in its URL, where a provider's key would be. */
export function fakeRpc(o: { path?: string; hostname?: string; port?: number } = {}): FakeRpc {
  const started = Date.now();
  const rpc: FakeRpc = {
    url: "",
    chainId: 8453,
    head: 1_000n,
    age: 1,
    blockTime: 0,
    balance: 10n ** 18n,
    deployed: true,
    archive: true,
    stocks: coreStocks(),
    staking: true,
    logSpan: null,
    behind: 0n,
    logAddresses: null,
    receipts: true,
    perSecond: null,
    keeps: null,
    events: [],
    count: {},
    broken: false,
    hangs: false,
    asked: new Set(),
    stop: () => server.stop(true),
  };
  const head = () =>
    rpc.head +
    BigInt(rpc.blockTime ? Math.floor((Date.now() - started) / 1_000 / rpc.blockTime) : 0);
  /** With a block time each block keeps its time; without one the head is always `age` seconds old. */
  const timeOf = (n: bigint) =>
    rpc.blockTime
      ? Math.floor(started / 1_000) - rpc.age + Number(n - rpc.head) * rpc.blockTime
      : Math.floor(Date.now() / 1_000) - rpc.age - Number(rpc.head - n);
  const forgotten = (tag: unknown) =>
    rpc.keeps !== null && /^0x/.test(String(tag)) && BigInt(tag as Hex) < head() - rpc.keeps;
  const logs = (q: { address?: unknown; fromBlock: Hex; toBlock: Hex }) => {
    const [from, to] = [BigInt(q.fromBlock), BigInt(q.toBlock)];
    if (rpc.logSpan !== null && to - from + 1n > rpc.logSpan)
      throw new Refusal(
        -32600,
        `Under the Free tier plan, you can make eth_getLogs requests with up to a ${rpc.logSpan} block range.`,
      );
    if (rpc.logAddresses !== null) {
      const n = Array.isArray(q.address) ? q.address.length : q.address ? 1 : 0;
      if (n === 0) throw new Refusal(-32701, "Please specify an address in your request");
      if (n > rpc.logAddresses)
        throw new Refusal(
          -32602,
          `A maximum of ${rpc.logAddresses} addresses is allowed. No limit on a dedicated node`,
        );
    }
    const newest = head() - rpc.behind;
    // By address the node refuses a range that it has not reached; without one it says nothing and cuts it.
    if (q.address && to > newest)
      throw new Refusal(-32602, "block range extends beyond current head block");
    return rpc.events
      .filter((n) => n >= from && n <= to && n <= newest)
      .map((n) => ({
        address: contractAt(0xee),
        topics: [],
        data: "0x",
        blockNumber: numberToHex(n),
        blockHash: hashOf(n),
        transactionHash: hashOf(n),
        transactionIndex: "0x0",
        logIndex: "0x0",
        removed: false,
      }));
  };
  const result = ({ method, params = [] }: Request, batch: Request[]): unknown => {
    rpc.asked.add(method);
    rpc.count[method] = (rpc.count[method] ?? 0) + 1;
    // One HTTP request is answered by one node.
    const lags = batch.some((r) => r.method === "eth_getLogs") ? rpc.behind : 0n;
    switch (method) {
      case "eth_chainId":
        return numberToHex(rpc.chainId);
      case "eth_blockNumber":
        return numberToHex(head() - lags);
      case "eth_getBlockByNumber": {
        const n = /^0x/.test(String(params[0])) ? BigInt(params[0] as Hex) : head();
        if (n > head()) return null;
        return {
          number: numberToHex(n),
          timestamp: numberToHex(timeOf(n)),
          hash: hashOf(n),
          parentHash: hashOf(n - 1n),
          baseFeePerGas: "0x1",
          transactions: [],
        };
      }
      case "eth_getLogs":
        return logs(params[0] as Parameters<typeof logs>[0]);
      case "eth_getTransactionByHash":
      case "eth_getTransactionReceipt":
        if (!rpc.receipts)
          throw new Refusal(
            -32602,
            "Archive requests require a personal token. Get one at: https://rpc.example/token",
          );
        return null;
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_gasPrice":
      case "eth_maxPriorityFeePerGas":
        return "0x1";
      case "eth_getCode":
        if (!rpc.staking && String(params[0]).toLowerCase() === NAMED.staking) return "0x";
        return rpc.deployed ? "0x60" : "0x";
      case "eth_getBalance":
        if ((params[1] !== "latest" && !rpc.archive) || forgotten(params[1]))
          throw new Error("missing trie node");
        return numberToHex(rpc.balance);
      case "eth_call": {
        if (forgotten(params[1])) throw new Error("missing trie node");
        const { data, to } = params[0] as { data: Hex; to?: string };
        // As a node does it: a call to an address without code succeeds and gives nothing.
        if (!rpc.staking && to?.toLowerCase() === NAMED.staking) return "0x";
        const { functionName, args = [] } = decodeFunctionData({ abi: ABI, data });
        const { outputs } = getAbiItem({ abi: ABI, name: functionName }) as AbiFunction;
        // The hub's own table: what a test names as a view is one.
        if (functionName === "viewOf") {
          const [token] = args as [string];
          const view = Object.entries(rpc.stocks).find(
            ([, t]) => t.toLowerCase() === token.toLowerCase(),
          )?.[0];
          return encodeAbiParameters(outputs, [view ?? contractAt(0)]);
        }
        const named =
          functionName === "registry"
            ? ORACLE_REGISTRY
            : functionName === "token" && to && rpc.stocks[to.toLowerCase()]
              ? rpc.stocks[to.toLowerCase()]
              : NAMED[functionName];
        return encodeAbiParameters(outputs, named ? [named] : outputs.map(zero));
      }
      default:
        throw new Error(`the fake RPC does not serve ${method}`);
    }
  };
  let second = { at: 0, used: 0 };
  const reply = (r: Request, batch: Request[]) => {
    try {
      const at = Math.floor(Date.now() / 1_000);
      if (second.at !== at) second = { at, used: 0 };
      if (rpc.perSecond !== null && ++second.used > rpc.perSecond)
        throw new Refusal(-32007, `${rpc.perSecond}/second request limit reached`);
      return { jsonrpc: "2.0", id: r.id, result: result(r, batch) };
    } catch (e) {
      const code = e instanceof Refusal ? e.code : -32000;
      return { jsonrpc: "2.0", id: r.id, error: { code, message: (e as Error).message } };
    }
  };
  const server = Bun.serve({
    port: o.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch: async (req) => {
      if (rpc.hangs) await new Promise(() => {});
      if (rpc.broken) return new Response(`no ${new URL(req.url).pathname} here`, { status: 500 });
      const body = (await req.json()) as Request | Request[];
      const all = Array.isArray(body) ? body : [body];
      const replies = all.map((r) => reply(r, all));
      // A plan's refusal comes with HTTP 400.
      const refused = replies.some((r) => r.error?.code === -32600);
      return Response.json(Array.isArray(body) ? replies : replies[0], {
        status: refused ? 400 : 200,
      });
    },
  });
  rpc.url = `http://${o.hostname ?? "127.0.0.1"}:${server.port}${o.path ?? ""}`;
  return rpc;
}
