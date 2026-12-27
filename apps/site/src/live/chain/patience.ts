// What a click needs from a node, asked for again while the node puts it off. The public nodes limit how often they answer,
// and one of several behind an address can be a block behind. viem tries a read a few times within about a second; an action
// that a click has started may not fail for less than a real outage, so it goes on asking for a while (client.ts).
import { BaseError, HttpRequestError, RpcRequestError, TimeoutError } from "viem";
import { ApiError } from "../api/client.ts";

/** Refused, and worth asking again: too often, too busy, no permission for the moment, or broken on the way. */
const LATER_STATUS = (s: number | undefined) =>
  s === undefined || s === 403 || s === 408 || s === 429 || s >= 500;
/** Limits (-32005, -32007, 429), an error of the node's own (-32603), and a block that it does not have yet (-32001). */
const LATER_CODE: ReadonlySet<number> = new Set([429, -32001, -32005, -32007, -32603]);
const LATER_TEXT =
  /header not found|block not found|unknown block|rate limit|request limit|too many requests/i;

/** True when the node gave no answer to the question. A revert or a refusal of the question itself is an answer. */
export function isPutOff(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  let later = false;
  let answered = false;
  e.walk((x) => {
    if (x instanceof RpcRequestError) {
      if (x.code === 3 || /revert/i.test(x.details)) answered = true;
      else if (LATER_CODE.has(x.code) || LATER_TEXT.test(x.details)) later = true;
      else if (x.status !== undefined && LATER_STATUS(x.status)) later = true;
    } else if (x instanceof HttpRequestError) later ||= LATER_STATUS(x.status);
    else if (x instanceof TimeoutError) later = true;
    return false;
  });
  return later && !answered;
}

const API_LATER: ReadonlySet<string> = new Set([
  "RATE_LIMITED",
  "NETWORK",
  "TIMEOUT",
  "UPSTREAM_RPC",
  "BAD_RESPONSE",
]);
/** The same for the API. Only for requests that may be made twice. */
export const isApiPutOff = (e: unknown): boolean => e instanceof ApiError && API_LATER.has(e.code);

/** `true` when an action begins to wait for an answer, `false` when that wait is over. */
export type OnWait = (isWaiting: boolean) => void;
export type Patience = {
  /** No new try after this long; the last error then stands. */
  forMs: number;
  pausesMs: readonly number[];
};
export const NODE_PATIENCE: Patience = { forMs: 45_000, pausesMs: [500, 1_000, 2_000, 3_000] };
/** An order's deadline runs from the block that was read before the API is asked. */
export const API_PATIENCE: Patience = { forMs: 20_000, pausesMs: [1_000, 2_000, 4_000] };

export async function askAgain<T>(
  ask: () => Promise<T>,
  o: { isLater: (e: unknown) => boolean; onWait: OnWait; patience: Patience },
): Promise<T> {
  const { forMs, pausesMs } = o.patience;
  const end = Date.now() + forMs;
  let tries = 0;
  try {
    for (;;) {
      try {
        return await ask();
      } catch (e) {
        const pause = pausesMs[Math.min(tries, pausesMs.length - 1)] as number;
        if (!o.isLater(e) || Date.now() + pause >= end) throw e;
        if (tries === 0) o.onWait(true);
        tries += 1;
        await new Promise((r) => setTimeout(r, pause));
      }
    }
  } finally {
    if (tries > 0) o.onWait(false);
  }
}
