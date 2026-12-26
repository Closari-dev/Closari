// The keeper's two RPCs behind one transport. viem's own fallback throws the last error whatever it is, and knows nothing of a
// node that is on another chain or stands still.
import {
  BaseError,
  createTransport,
  type EIP1193RequestFn,
  HttpRequestError,
  shouldThrow,
  TimeoutError,
  type Transport,
} from "viem";

import { isNodeBehind } from "./rpc.ts";

export type RpcName = "primary" | "secondary";
const NAMES = ["primary", "secondary"] as const;
type Ask = (args: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;

/** What a transaction needs. All of it goes to one node, for the nonce, the send and the receipt belong together. */
const OF_TRANSACTIONS = new Set([
  "eth_sendRawTransaction",
  "eth_getTransactionCount",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
]);

/** How long the primary is left alone after it did not answer. */
export const RPC_REST_MS = 30_000;

/** No answer at all: no connection, an HTTP error, a timeout. An answer with an error in it is an answer, and so is a refused
 *  response size. */
const unanswered = (e: unknown): boolean =>
  e instanceof BaseError &&
  e.walk(
    (x) => x instanceof TimeoutError || (x instanceof HttpRequestError && x.status !== 413),
  ) !== null;

export type TwoRpcs = {
  transport: Transport;
  /** The chain that both must serve. */
  serves(chainId: number): void;
  /** Whether this RPC has just named that chain. One that has not is asked for it before anything else, and so is one that
   *  has been silent since: another node may answer there now. */
  proven(which: RpcName, yes: boolean): void;
  /** Until the next call this RPC is not asked at all, whatever it would answer. */
  avoid(which: RpcName | null): void;
};

/** Asks the primary, and the second one whatever the primary does not answer; for transactions it can be the other way round
 *  (`transactions`). After a silence the one that is asked before the other rests for `restMs`, so
 *  that one that hangs costs a timeout now and then instead of one for each read; it does not rest while it is the only one
 *  that may be asked. When both fail, the error is one that a node really gave: an RPC that was passed over has said nothing,
 *  and an answer says more than a silence. */
export function twoRpcs(
  transports: Record<RpcName, Transport>,
  opts: {
    restMs?: number;
    now?: () => number;
    /** Which one is asked before the other for what a transaction needs (default: the primary, as for everything). */
    transactions?: RpcName;
  } = {},
): TwoRpcs {
  const { restMs = RPC_REST_MS, now = Date.now, transactions = "primary" } = opts;
  let chainId: number | undefined;
  let avoided: RpcName | null = null;
  const restUntil = { primary: 0, secondary: 0 };
  const proven = { primary: false, secondary: false };

  const transport: Transport = (o) => {
    const ask = {
      primary: transports.primary({ ...o, retryCount: 0 }).request as Ask,
      secondary: transports.secondary({ ...o, retryCount: 0 }).request as Ask,
    };
    /** One question at a time: a batch of reads waits for the same answer. */
    const proofs: Partial<Record<RpcName, Promise<void>>> = {};
    const prove = async (n: RpcName) => {
      if (proven[n] || chainId === undefined) return;
      proofs[n] ??= ask[n]({ method: "eth_chainId" })
        .then((id) => {
          if (Number(id) !== chainId) throw new Error(`the ${n} RPC serves another chain`);
          proven[n] = true;
        })
        .finally(() => {
          proofs[n] = undefined;
        });
      await proofs[n];
    };

    return createTransport({
      key: "twoRpcs",
      name: "Two RPCs",
      type: "twoRpcs",
      retryCount: 2,
      request: (async (args: unknown, options?: { signal?: AbortSignal }) => {
        const heard: { error: unknown; weight: number }[] = [];
        const { method } = args as { method: string };
        const order =
          transactions === "secondary" && OF_TRANSACTIONS.has(method)
            ? ([...NAMES].reverse() as RpcName[])
            : NAMES;
        for (const n of order) {
          if (n === avoided) continue;
          if (n === order[0] && avoided === null && now() < restUntil[n]) continue;
          let asked = false;
          try {
            await prove(n);
            asked = true;
            return await ask[n](args, options);
          } catch (error) {
            if (options?.signal?.aborted) throw error;
            // One block behind: the same node has it in a moment, and the other RPC may take none of these requests.
            if (isNodeBehind(error)) throw error;
            const silent = unanswered(error);
            if (silent) {
              proven[n] = false;
              restUntil[n] = now() + restMs;
            } else if (asked && shouldThrow(error as Error)) throw error;
            heard.push({ error, weight: silent ? 1 : asked ? 2 : 0 });
          }
        }
        const [most] = heard.sort((a, b) => b.weight - a.weight);
        throw most?.error ?? new Error("no RPC may be asked now");
      }) as EIP1193RequestFn,
    });
  };
  return {
    transport,
    serves(id) {
      chainId = id;
    },
    proven(which, yes) {
      proven[which] = yes;
    },
    avoid(which) {
      avoided = which;
      // Whoever wants an RPC asked knows better than its last failure.
      for (const n of NAMES) if (n !== which) restUntil[n] = 0;
    },
  };
}
