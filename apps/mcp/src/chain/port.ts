// The narrow chain interface the recovery-mode reader uses (spec D31–D33), so tests can fake it. viemPort is the real
// one. Errors leave the port as fixed codes only: the RPC URL can hold a provider key, and viem's texts carry it.
import { proof } from "@closari/core";
import {
  ERROR_ABI,
  isNodeBehind,
  isPagingError,
  type LogQuery,
  revertName,
  rpcHttp,
  withErrors,
} from "@closari/service";
import {
  type Abi,
  type Address,
  BaseError,
  createPublicClient,
  decodeErrorResult,
  formatLog,
  type Hex,
  http,
  type Log,
  numberToHex,
  type RpcLog,
  toEventSelector,
} from "viem";
import { ApiFailure } from "../api/client.ts";
import { CHAIN_REVERTED, MCP_MESSAGES } from "../copy.ts";

/** The pager's query plus an optional indexed topic1 (an account's Trade logs: topic1 = owner). */
export type ChainLogQuery = LogQuery & { topic1?: Hex };
export type ReadCall = {
  address: Address;
  abi: Abi | readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
  blockNumber?: bigint;
};
export type Head = { number: bigint; timestamp: number };
export type GasCall = { from: Address; to: Address; data: Hex };

export interface ChainPort {
  /** The latest block. */
  getBlock(): Promise<Head>;
  read<T>(call: ReadCall): Promise<T>;
  /** Whether a contract stands at the address; at the latest block when none is given. */
  /** The code at an address; undefined or "0x" when there is none. */
  code(address: Address, blockNumber?: bigint): Promise<Hex | undefined>;
  /** Paging errors (a range the RPC refuses) leave raw, so the adaptive pager can shrink its span. */
  getLogs(q: ChainLogQuery): Promise<Log[]>;
  estimateGas(tx: GasCall): Promise<bigint>;
  chainId(): Promise<number>;
}

const HEX_DATA = /^0x[0-9a-fA-F]{8,}$/;

/** A revert name from raw JSON-RPC revert data (eth_estimateGas, eth_call), when viem did not decode it. */
function rawRevertName(e: unknown): string | undefined {
  if (!(e instanceof BaseError)) return undefined;
  let name: string | undefined;
  e.walk((x) => {
    const data = (x as { data?: unknown }).data;
    if (typeof data !== "string" || !HEX_DATA.test(data)) return false;
    try {
      name = decodeErrorResult({ abi: ERROR_ABI, data: data as Hex }).errorName;
      return true;
    } catch {
      return false;
    }
  });
  return name;
}

/** Every chain error as a fixed code (D33): a decoded revert is SIMULATION_REVERTED with its name only; anything
 *  else is CHAIN_UNAVAILABLE, a node's internal error (-32603) too, which viem reports as a revert with the node's text
 *  as its reason. The error's own text never passes: it can hold the RPC URL.
 *
 *  `details.absent` is core's `proof.isRevert` on the original error: true only for the contract's own answer (a
 *  revert or an empty return), false for a revert known by its data alone. Only the settlement verifier reads it (ChainReader.proofReader); tool output leaves it out (errors.ts). */
export function chainFailure(e: unknown): ApiFailure {
  if (e instanceof ApiFailure) return e;
  const absent = proof.isRevert(e);
  const name = (absent ? revertName(e) : undefined) ?? rawRevertName(e);
  if (name)
    return new ApiFailure("SIMULATION_REVERTED", CHAIN_REVERTED, 0, { error: name, absent });
  return new ApiFailure("CHAIN_UNAVAILABLE", MCP_MESSAGES.CHAIN_UNAVAILABLE, 0);
}

const guard = async <T>(f: () => Promise<T>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    throw chainFailure(e);
  }
};

/** The real port: a viem public client over http(rpcUrl). No chain definition is needed for these calls. */
export function viemPort(rpcUrl: string, o: { timeoutMs?: number } = {}): ChainPort {
  const client = createPublicClient({
    transport: http(rpcUrl, { retryCount: 1, retryDelay: 100, timeout: o.timeoutMs ?? 10_000 }),
  });
  // Event logs go with a proof of how far the node is: some public RPCs answer for a range that they have not reached yet.
  const logClient = createPublicClient({
    transport: rpcHttp(rpcUrl, {
      batchSize: 1,
      retryCount: 1,
      impatient: true,
      timeoutMs: o.timeoutMs,
    }),
  });
  return {
    getBlock: () =>
      guard(async () => {
        const b = await client.getBlock({ blockTag: "latest" });
        if (b.number === null) throw new Error("pending block");
        return { number: b.number, timestamp: Number(b.timestamp) };
      }),
    read: <T>(c: ReadCall) =>
      guard(
        async () =>
          (await client.readContract({
            address: c.address,
            abi: withErrors(c.abi as Abi),
            functionName: c.functionName,
            args: c.args,
            blockNumber: c.blockNumber,
          } as never)) as T,
      ),
    code: (address, blockNumber) => guard(() => client.getCode({ address, blockNumber })),
    async getLogs(q) {
      // rawGetLogs (@closari/service) plus the optional topic1 filter.
      const params = {
        address: q.address,
        topics: [q.events.map((e) => toEventSelector(e)), ...(q.topic1 ? [q.topic1] : [])],
        fromBlock: numberToHex(q.fromBlock),
        toBlock: numberToHex(q.toBlock),
      };
      try {
        const raw = (await logClient.request({
          method: "eth_getLogs",
          params: [params as never],
        })) as RpcLog[];
        return raw.map((l) => formatLog(l));
      } catch (e) {
        if (isPagingError(e) || isNodeBehind(e)) throw e;
        throw chainFailure(e);
      }
    },
    estimateGas: (tx) =>
      guard(() => client.estimateGas({ account: tx.from, to: tx.to, data: tx.data })),
    chainId: () => guard(() => client.getChainId()),
  };
}
