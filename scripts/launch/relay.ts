// The RPC behind a rehearsal: the public node of chain 8453 for everything it answers, and an archive node, whose quota is
// shared, only for state that the public one has dropped. It counts those calls and stops at a limit. It also keeps both URLs,
// which may hold a key, out of the command line of the node that asks here. It passes on nothing that could send a transaction.

/** What reads the state of a block. The public node forgets it after some minutes. */
const STATE = new Set([
  ...["eth_getBalance", "eth_getCode", "eth_getStorageAt", "eth_getTransactionCount"],
  ...["eth_getProof", "eth_call", "eth_getAccount", "eth_getAccountInfo"],
]);
const READS =
  /^(eth_(get|block|chainId|call|gasPrice|feeHistory|maxPriorityFeePerGas|syncing)|net_|web3_)/;
const TRIES = 6;

type Call = { id: unknown; method: string; params?: unknown };
type Answer = { id?: unknown; error?: { code?: number; message?: string } };

export type Relay = {
  url: string;
  /** Calls that went to the archive node so far. */
  archived: () => number;
  /** All calls. */
  total: () => number;
  stop: () => void;
};

export function startRelay(options: {
  upstream: string;
  /** Another public node, asked in turn when the first one gives no answer: such nodes limit how much one computer may ask. */
  spare?: string | undefined;
  archive?: string | undefined;
  limit: number;
  /** The pause before the public node is asked again; it doubles each time. */
  pauseMs?: number;
}): Relay {
  const { upstream, spare, archive, limit, pauseMs = 500 } = options;
  let archived = 0;
  let total = 0;
  const ask = async (url: string, body: string): Promise<Answer | Answer[] | null> => {
    try {
      const headers = { "content-type": "application/json" };
      const signal = AbortSignal.timeout(30_000);
      const response = await fetch(url, { method: "POST", body, headers, signal });
      return response.ok ? ((await response.json()) as Answer | Answer[]) : null;
    } catch {
      return null;
    }
  };
  /** Null when no node gave an answer at all, after some tries. */
  const patiently = async (urls: readonly string[], body: string) => {
    for (let i = 0; i < TRIES; i++) {
      for (const url of urls) {
        const answer = await ask(url, body);
        if (answer) return answer;
      }
      if (i < TRIES - 1) await Bun.sleep(pauseMs * 2 ** i);
    }
    return null;
  };
  const refuse = (calls: Call[], message: string) => {
    const all = calls.map(({ id }) => ({ jsonrpc: "2.0", id, error: { code: -32_000, message } }));
    return Response.json(all.length === 1 ? all[0] : all);
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    fetch: async (request) => {
      const body = await request.text();
      const parsed = JSON.parse(body) as Call | Call[];
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      total += calls.length;
      const writes = calls.find(({ method }) => !READS.test(method));
      if (writes) return refuse(calls, `the rehearsal does not pass on ${writes.method}`);
      const answer = await patiently(spare ? [upstream, spare] : [upstream], body);
      const failed = !answer || [answer].flat().some(({ error }) => error);
      if (!failed) return Response.json(answer);
      const needsState = calls.some(({ method }) => STATE.has(method));
      if (needsState && archive && archived + calls.length <= limit) {
        archived += calls.length;
        const old = await patiently([archive], body);
        if (old) return Response.json(old);
      }
      if (answer) return Response.json(answer);
      return refuse(calls, `the RPC gave no answer to ${calls[0]?.method}`);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    archived: () => archived,
    total: () => total,
    stop: () => void server.stop(true),
  };
}
