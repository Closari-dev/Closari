// What the services need of an RPC beyond viem's http(): event logs that are whole, old state from a provider that keeps it, and
// patience with a limit of requests a second. Measured in December 2026. A public RPC is a pool of nodes, some of them a few blocks
// behind; asked for logs up to a block that its node does not have yet, one of them answered for the blocks that it had and said
// nothing. Base's own public RPC takes 25 requests a second, counts each one in a batch, and serves no event logs.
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

/** Base's largest free RPC answers a question for a transaction that it does not know with HTTP 403 and "Archive requests require a
 *  personal token" (code -32602), where other nodes answer null; in a batch it does so now and then. A 403 is no silence when a
 *  node says something with it, so its body is read like any other answer. */
const reads403 = (async (url: string, init: RequestInit) => {
  const r = await fetch(url, init);
  if (r.status !== 403) return r;
  const text = await r.text();
  const says = /^\s*[[{]/.test(text) && text.includes('"jsonrpc"');
  return new Response(text, {
    status: says ? 200 : 403,
    statusText: r.statusText,
    headers: { "content-type": says ? "application/json" : (r.headers.get("content-type") ?? "") },
  });
}) as typeof fetch;

/** The node does not know the transaction, and says so by asking for a token: unknown to this node, and no proof that the
 *  transaction does not exist. */
export function isUnknownHere(e: unknown): boolean {
  return (
    e instanceof BaseError &&
    e.walk(
      (x) =>
        x instanceof BaseError &&
        /archive requests? requires?/i.test(`${x.shortMessage} ${x.details}`),
    ) !== null
  );
}

/** The RPC takes no more requests at this moment. In a batch each refused request has an error of its own, and the HTTP status
 *  says nothing. */
export function isRateLimited(e: unknown): boolean {
  return (
    e instanceof BaseError &&
    e.walk((x) => {
      const { code, status } = x as { code?: unknown; status?: unknown };
      if (status === 429 || code === 429 || code === -32007 || code === -32011) return true;
      return (
        x instanceof BaseError &&
        /(request|rate) limit (reached|exceeded)|too many requests/i.test(x.details ?? "")
      );
    }) !== null
  );
}
/** A refused request is asked again after this long, so many times; the requests of one batch come through second by second. */
const LIMIT_PAUSE_MS = 1_000;
const LIMIT_TRIES = 3;
/** The RPC behind which there is no other: a tick with six stocks asks for 160 values, and Base's own node gives 25 a second. */
export const LAST_LIMIT_TRIES = 12;

type Reply = { id: unknown; result?: unknown; error?: { code: number; message: string } };

/** http() with batches, and with a proof for `eth_getLogs`: the request goes out in one HTTP request with
 *  `eth_blockNumber` before it, so the same node says how far it is. When that is below the range's end, the answer is
 *  refused (NodeBehindError) instead of taken for a range without events. */
export function rpcHttp(
  url: string,
  o: {
    batchSize: number;
    retryCount: number;
    /** Do not wait when the RPC takes no more requests: the caller has a pace of its own. */
    impatient?: boolean;
    /** How long one request may take (default 10 s). */
    timeoutMs?: number;
    /** The pause after such a refusal. */
    limitPauseMs?: number;
    /** How often it is asked again (default 3). */
    limitTries?: number;
  },
): Transport {
  const patient = async <T>(once: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    for (let tries = 1; ; tries++)
      try {
        return await once();
      } catch (e) {
        if (
          o.impatient ||
          tries > (o.limitTries ?? LIMIT_TRIES) ||
          signal?.aborted ||
          !isRateLimited(e)
        )
          throw e;
        await Bun.sleep(o.limitPauseMs ?? LIMIT_PAUSE_MS);
      }
  };
  const plain = http(url, {
    batch: { batchSize: o.batchSize },
    fetchFn: reads403,
    retryCount: 0,
    timeout: o.timeoutMs,
  });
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
          patient(
            () =>
              args.method === "eth_getLogs" ? logs(args, options?.signal) : ask(args, options),
            options?.signal,
          )) as EIP1193RequestFn,
      },
      inner.value,
    );
  };
}

/** The node no longer keeps state that old. */
const STATE_PRUNED =
  /missing trie node|historical state|state (is )?not available|pruned|old data not available|archive requests? requires?/i;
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

/** Somewhat more than a day of Base, which makes five blocks a second. */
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

/** `apart`: seconds between the newest blocks of the two, as last compared; null: not known. */
export type BothHeads = {
  primary: bigint;
  secondary: bigint | null;
  secondaryDown: boolean;
  apart?: number | null;
};

/** How often the second RPC is asked for its head: its quota may be small. */
export const SECOND_HEAD_EVERY_MS = 60_000;

/** The heads of both RPCs. They are compared at one moment, once a minute; in between the second head is the primary's plus
 *  the distance that was measured then. `client` may go to the second RPC when the primary fails, so the comparison needs the
 *  primary by itself (`alone`). */
export function headsOf(
  c: { client: PublicClient; client2?: PublicClient; alone?: PublicClient },
  o: { everyMs?: number; now?: () => number } = {},
): () => Promise<BothHeads> {
  const { everyMs = SECOND_HEAD_EVERY_MS, now = Date.now } = o;
  const { client, client2, alone = client } = c;
  let measured: { at: number; ahead: bigint | null; apart: number | null } | undefined;
  return async () => {
    if (!client2)
      return {
        primary: await client.getBlockNumber({ cacheTime: 0 }),
        secondary: null,
        secondaryDown: false,
      };
    if (!measured || now() - measured.at >= everyMs) {
      const at = now();
      const [a, b] = await Promise.all([
        alone.getBlock().catch(() => null),
        client2.getBlock().catch(() => null),
      ]);
      measured = {
        at,
        ahead: a && b ? b.number - a.number : b ? 0n : null,
        apart: a && b ? Math.abs(Number(b.timestamp - a.timestamp)) : null,
      };
      if (a)
        return {
          primary: a.number,
          secondary: b?.number ?? null,
          secondaryDown: b === null,
          apart: measured.apart,
        };
    }
    const primary = await client.getBlockNumber({ cacheTime: 0 });
    const { ahead, apart } = measured;
    return {
      primary,
      secondary: ahead === null ? null : primary + ahead,
      secondaryDown: ahead === null,
      apart,
    };
  };
}
