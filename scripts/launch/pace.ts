// Keeps to the rate that a node allows. Base's public node takes 25 requests a second from one computer and answers each one
// above that with "25/second request limit reached", in the middle of a batch too. Forge, cast and our own reads do not keep to
// any rate, and one refused answer can stop a broadcast. So every command puts this in front of its RPC: a server on this
// computer that passes the requests on, a few at a time, and asks again for those that were refused for the rate. The tools
// that the command starts get its address as well, so one pace holds for all of them.
import { setTimeout as sleep } from "node:timers/promises";
import { type HttpTransport, type HttpTransportConfig, http } from "viem";

/** Requests a second. RPC_PACE changes it; 0 turns it off. */
const USUAL = 18;
/** Requests that go out together. With 18 a second no second has more than 20, wherever it begins: 25 are allowed. */
const TOGETHER = 5;
const TRIES = 8;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

type Call = { id?: unknown; method?: string };
type Answer = { id?: unknown; error?: { code?: number; message?: string } };
/** What nodes say when they were asked too often. */
const isTooOften = ({ error }: Answer): boolean =>
  error !== undefined &&
  ([-32_005, -32_007, -32_016, 429].includes(Number(error.code)) ||
    /rate limit|request limit|too many requests/i.test(String(error.message)));
const sends = (calls: readonly Call[]): boolean =>
  calls.some(({ method }) => method?.startsWith("eth_send"));

export type Pace = { url: string; stop: () => void };
export function startPace(
  upstream: string,
  perSecond = USUAL,
  { together = TOGETHER, pauseMs = 1_000 } = {},
): Pace {
  /** When the next request may go out. */
  let free = 0;
  const turn = async (count: number) => {
    const from = Math.max(free, Date.now());
    free = from + (count * 1_000) / perSecond;
    if (from > Date.now()) await sleep(from - Date.now());
  };
  const failed = (calls: readonly Call[], message: string): Answer[] =>
    calls.map(({ id }) => ({ jsonrpc: "2.0", id, error: { code: -32_000, message } }));

  /** The answers of these requests, in any order. Only what was refused for the rate is asked again: it has done nothing. */
  const ask = async (all: readonly Call[]): Promise<Answer[]> => {
    const done: Answer[] = [];
    let open = all;
    let last: Answer[] = [];
    for (let i = 0; i < TRIES && open.length; i++) {
      if (i) await sleep(pauseMs * Math.min(i, 5));
      await turn(open.length);
      let response: Response;
      try {
        response = await fetch(upstream, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // One request goes alone: some nodes take no list.
          body: JSON.stringify(open.length === 1 ? open[0] : open),
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        // A transaction may have arrived although no answer came: whoever sent it has to look at the chain.
        last = failed(open, "the RPC gave no answer");
        if (sends(open)) break;
        continue;
      }
      const body: unknown = await response.json().catch(() => null);
      if (response.status === 429) {
        last = failed(open, "the RPC was asked too often");
        continue;
      }
      if (body === null || typeof body !== "object") {
        last = failed(open, `the RPC answers ${response.status}`);
        if (sends(open) || (response.status >= 400 && response.status < 500)) break;
        continue;
      }
      const answers = [body].flat() as Answer[];
      const good = answers.filter((a) => !isTooOften(a));
      last = answers.filter(isTooOften);
      done.push(...good);
      const has = new Set(good.map(({ id }) => id));
      open = open.filter(({ id }) => !has.has(id));
      // A list that was refused as a whole has one answer without an id.
      if (last.length === 0 && open.length)
        return [...done, ...failed(open, "no answer in the list")];
    }
    return open.length ? [...done, ...(last.length ? last : failed(open, "no answer"))] : done;
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    fetch: async (request) => {
      const parsed = (await request.json()) as Call | Call[];
      if (!Array.isArray(parsed)) return Response.json((await ask([parsed]))[0]);
      const parts: Call[][] = [];
      for (let i = 0; i < parsed.length; i += together) parts.push(parsed.slice(i, i + together));
      return Response.json((await Promise.all(parts.map(ask))).flat());
    },
  });
  // It ends with the command.
  server.unref();
  return { url: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

const running = new Map<string, string>();
/** The address to use in place of this RPC's. A node of this computer has no limit and stays as it is. */
export function paced(url: string, env: Record<string, string | undefined> = process.env): string {
  const local = URL.canParse(url) && LOOPBACK.has(new URL(url).hostname);
  const perSecond = env.RPC_PACE === undefined ? (local ? 0 : USUAL) : Number(env.RPC_PACE);
  if (!(perSecond > 0)) return url;
  const known = running.get(url);
  if (known) return known;
  const own = startPace(url, perSecond).url;
  running.set(url, own);
  // Asked for once more, by a part of the same command, it is already the right one.
  running.set(own, own);
  return own;
}

/**
 * The way to a node for viem: through the pace, and with patience. An answer can wait for its turn, for a second try and for a
 * slow node, and viem gives up after ten seconds unless it is told otherwise.
 */
const PATIENCE = 120_000;
export const patient = (url: string, config: HttpTransportConfig = {}): HttpTransport =>
  http(paced(url), { timeout: PATIENCE, ...config });
