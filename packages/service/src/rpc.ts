// What the services need of an RPC beyond viem's http(): event logs that are whole, and old state from the one provider that
// keeps it. Measured on chain 4663 in December 2026: the public RPC is a pool of nodes, some of them a few blocks behind. Asked
// for logs up to a block that its node does not have yet, it answers for the blocks that it has and says nothing. It also
// forgets state after some minutes.
import {
  type Address,
  BaseError,
  createTransport,
  type EIP1193RequestFn,
  type Hex,
  http,
  type PublicClient,
  RpcRequestError,
  type Transport,
} from "viem";
import { getHttpRpcClient } from "viem/utils";

type Ask = (args: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
type Args = { method: string; params?: unknown };

/** The node that answered does not have the last block of the range yet, so its logs may lack some. */
export class NodeBehindError extends BaseError {
  constructor(
    readonly head: bigint,
    readonly toBlock: bigint,
  ) {
    super(`the node's newest block is ${head}, and the logs were asked for up to ${toBlock}`, {
      name: "NodeBehindError",
    });
  }
}

/** The node has not reached the range: our own finding, or its refusal when the logs were asked for by address. A smaller
 *  range does not help, a moment does. */
export function isNodeBehind(e: unknown): boolean {
  return (
    e instanceof BaseError &&
    e.walk(
      (x) =>
        x instanceof NodeBehindError ||
        (x instanceof BaseError &&
          /beyond (the )?current head/i.test(`${x.shortMessage} ${x.details}`)),
    ) !== null
  );
}

/** Some providers refuse a batch with an HTTP error and one JSON-RPC error for each request in it. viem would keep only the
 *  HTTP status of that; what the provider says decides whether a smaller range helps. */
const keepsErrors = (async (url: string, init: RequestInit) => {
  const r = await fetch(url, init);
  if (r.ok) return r;
  const text = await r.text();
  const many = /^\s*\[/.test(text);
  return new Response(text, {
    status: many ? 200 : r.status,
    statusText: r.statusText,
    headers: { "content-type": many ? "application/json" : (r.headers.get("content-type") ?? "") },
  });
}) as typeof fetch;

type Reply = { id: unknown; result?: unknown; error?: { code: number; message: string } };

/** http() with batches, and with a proof for `eth_getLogs`: the request goes out in one HTTP request with
 *  `eth_blockNumber` before it, so the same node says how far it is. When that is below the range's end, the answer is
 *  refused (NodeBehindError) instead of taken for a range without events. */
export function rpcHttp(url: string, o: { batchSize: number; retryCount: number }): Transport {
  const plain = http(url, { batch: { batchSize: o.batchSize }, retryCount: 0 });
  return (params) => {
    const inner = plain(params);
    const ask = inner.request as Ask;
    const node = getHttpRpcClient(url, { fetchFn: keepsErrors, timeout: inner.config.timeout });
    const logs = async (args: Args, signal?: AbortSignal) => {
      const body = [
        { id: 1, method: "eth_blockNumber", params: [] },
        { id: 2, method: args.method, params: args.params },
      ];
      const replies = (await node.request({
        body: body as never,
        fetchOptions: signal ? { signal } : undefined,
      })) as unknown as Reply[];
      const [head, found] = body.map((b) => {
        const r = replies.find((x) => String(x.id) === String(b.id));
        const error = r ? r.error : { code: -32603, message: "Missing response for request." };
        if (error) throw new RpcRequestError({ body: b, error, url });
        return r?.result;
      });
      const to = (args.params as [{ toBlock?: string }])[0].toBlock;
      if (to?.startsWith("0x") && BigInt(head as Hex) < BigInt(to))
        throw new NodeBehindError(BigInt(head as Hex), BigInt(to));
      return found;
    };
    return createTransport(
      {
        key: "rpcHttp",
        name: "HTTP JSON-RPC with whole logs",
        type: "http",
        retryCount: o.retryCount,
        timeout: inner.config.timeout,
        request: ((args: Args, options?: { signal?: AbortSignal }) =>
          args.method === "eth_getLogs"
            ? logs(args, options?.signal)
            : ask(args, options)) as EIP1193RequestFn,
      },
      inner.value,
    );
  };
}

/** The node no longer keeps state that old. */
const STATE_PRUNED =
  /missing trie node|historical state|state (is )?not available|pruned|old data not available/i;
/** anvil's one sentence for a block it holds no state for: a block below its height is gone (pruned, or not kept over a
 *  restart), a block above it has not been reached yet. */
const OUT_OF_RANGE = /block height is (\d+) but requested was (\d+)/i;

export function isStateUnavailable(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  return (
    e.walk((x) => {
      if (!(x instanceof BaseError)) return false;
      const text = `${x.shortMessage} ${x.details}`;
      const range = OUT_OF_RANGE.exec(text);
      if (range) return BigInt(range[2] as string) < BigInt(range[1] as string);
      return STATE_PRUNED.test(text);
    }) !== null
  );
}

const STATE_METHODS = new Set(["eth_call", "eth_getBalance", "eth_getCode", "eth_getStorageAt"]);

/** Everything goes to `now`. Only a read of state that it no longer has goes to `old`, whose quota may be small. `old` has to
 *  name the same chain before its earliest answer is used. */
export function withOldState(now: Transport, old: Transport, chainId: number): Transport {
  return (params) => {
    const ask = now(params).request as Ask;
    const askOld = old(params).request as Ask;
    let proof: Promise<void> | undefined;
    const prove = () => {
      proof ??= askOld({ method: "eth_chainId" }).then((id) => {
        if (Number(id) !== chainId) throw new Error("the second RPC serves another chain");
      });
      proof.catch(() => {
        proof = undefined;
      });
      return proof;
    };
    return createTransport({
      key: "withOldState",
      name: "RPC with old state from another",
      type: "withOldState",
      // Each of the two has retries of its own.
      retryCount: 0,
      request: (async (args: Args, options?: { signal?: AbortSignal }) => {
        try {
          return await ask(args, options);
        } catch (e) {
          if (!STATE_METHODS.has(args.method) || !isStateUnavailable(e)) throw e;
          await prove();
          return askOld(args, options);
        }
      }) as EIP1193RequestFn,
    });
  };
}

/** About a day of chain 4663, which makes some six blocks a second. */
const LONG_AGO = 500_000n;

/** Does the client serve old state? A balance at START_BLOCK (block 1 at least), the oldest state that is read. When that
 *  block is young, as on the day of the deployment, any node still has it: then a block of a day ago is asked for. True: it does;
 *  false: the node says that state is gone. Any other error (a timeout, a 429, a node behind that block) says nothing and is
 *  thrown. */
export async function probeArchive(client: PublicClient, startBlock: bigint): Promise<boolean> {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const dayAgo = head - LONG_AGO;
  const oldest = dayAgo > 0n && dayAgo < startBlock ? dayAgo : startBlock;
  try {
    await client.getBalance({
      address: "0x0000000000000000000000000000000000000000" as Address,
      blockNumber: oldest > 1n ? oldest : 1n,
    });
    return true;
  } catch (e) {
    if (isStateUnavailable(e)) return false;
    throw e;
  }
}

export type BothHeads = { primary: bigint; secondary: bigint | null; secondaryDown: boolean };

/** How often the second RPC is asked for its head. It is there for old state, and its quota may be small. */
export const SECOND_HEAD_EVERY_MS = 60_000;

/** The heads of both RPCs. They are compared at one moment, once a minute; in between the second head is the primary's plus
 *  the distance that was measured then. */
export function headsOf(
  c: { client: PublicClient; client2?: PublicClient },
  o: { everyMs?: number; now?: () => number } = {},
): () => Promise<BothHeads> {
  const { everyMs = SECOND_HEAD_EVERY_MS, now = Date.now } = o;
  const { client, client2 } = c;
  let measured: { at: number; ahead: bigint | null } | undefined;
  return async () => {
    if (!client2)
      return {
        primary: await client.getBlockNumber({ cacheTime: 0 }),
        secondary: null,
        secondaryDown: false,
      };
    if (!measured || now() - measured.at >= everyMs) {
      const at = now();
      const [primary, secondary] = await Promise.all([
        client.getBlockNumber({ cacheTime: 0 }),
        client2.getBlockNumber({ cacheTime: 0 }).catch(() => null),
      ]);
      measured = { at, ahead: secondary === null ? null : secondary - primary };
      return { primary, secondary, secondaryDown: secondary === null };
    }
    const primary = await client.getBlockNumber({ cacheTime: 0 });
    const { ahead } = measured;
    return {
      primary,
      secondary: ahead === null ? null : primary + ahead,
      secondaryDown: ahead === null,
    };
  };
}
