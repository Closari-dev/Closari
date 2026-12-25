import {
  type AbiEvent,
  type Address,
  BaseError,
  formatLog,
  HttpRequestError,
  type Log,
  numberToHex,
  type PublicClient,
  type RpcLog,
  TimeoutError,
  toEventSelector,
} from "viem";
import { mapLimit } from "./concurrency.ts";
import { safeErrorText } from "./errors.ts";
import type { Logger } from "./log.ts";
import { isNodeBehind, isRateLimited } from "./rpc.ts";

export const LOG_SPAN_INITIAL = 2_000n;
/** What the public RPC of Base that serves logs allows: 2.8 hours of blocks. */
export const LOG_SPAN_MAX = 50_000n;
/** Public RPCs take few addresses, and refuse a request for logs without any. */
export const LOG_ADDRESSES_MAX = 10;
/** Requests for one page that run at the same time. */
const LOG_REQUESTS = 4;
export const CLEAN_PAGES_TO_GROW = 4;
export const NEAR_CAP_LOGS = 9_000; // the 10,000-log cap
/** The pause before a page is tried again at half the span; it doubles up to the maximum until a page is clean. */
const PAUSE_MS = 250;
const PAUSE_MAX_MS = 4_000;
/** A node that is behind the range is asked again after this long, so many times: another one of the pool may answer, or
 *  it has caught up. */
const BEHIND_PAUSE_MS = 1_000;
const BEHIND_TRIES = 10;

export type LogFilter = { name: string; address?: Address[]; events: readonly AbiEvent[] };
export type LogQuery = {
  address?: Address[];
  events: readonly AbiEvent[];
  fromBlock: bigint;
  toBlock: bigint;
};
/** `signal` is aborted once the page no longer waits for this request (it timed out, or another one failed). */
export type GetLogs = (q: LogQuery, signal?: AbortSignal) => Promise<Log[]>;
export type Page = { from: bigint; to: bigint; logs: Log[] };
export type PagerOptions = {
  getLogs: GetLogs;
  filters: LogFilter[];
  /** Further filters for the same range, once the logs of `filters` are there: a market that is listed in this page can have
   *  trades in it. */
  follow?: (logs: Log[]) => LogFilter[];
  /** Addresses in one request; a longer list is asked for in parts. */
  maxAddresses?: number;
  initialSpan?: bigint;
  maxSpan?: bigint;
  timeoutMs?: number;
  log?: Logger;
  /** Called on every failure at a span of one block, with the consecutive count (spec §6.3 `logsUnpageable`). */
  onUnpageable?: (block: bigint, attempts: number) => void;
  sleep?: (ms: number) => Promise<void>;
};

export class LogsUnpageableError extends Error {
  constructor(readonly block: bigint) {
    super(`eth_getLogs keeps failing for the single block ${block}`);
    this.name = "LogsUnpageableError";
  }
}

class PageTimeout extends Error {
  constructor() {
    super("eth_getLogs timed out");
    this.name = "PageTimeout";
  }
}

const RANGE_TEXT = /range|limit|too many|exceed|results|response size|too large/i;

/** A plan's limit in the providers' own words, whatever code they give it (-32600, -32701 and 35 were seen). */
const SPAN_TEXT = /block range|blocks range|ranges? over \d+ blocks|max(imum)? results/i;
/** What no smaller range cures. */
const NOT_THE_RANGE = /addresses is allowed|specify an address/i;

/** An error that a smaller range can cure: JSON-RPC -32005, or -32602, -32000 and -32614 naming a range, limit or size, or any
 *  code naming a block range, HTTP 413, a timeout. Not a node that is behind the range, nor a limit of requests a second. */
export function isPagingError(e: unknown): boolean {
  if (isNodeBehind(e) || isRateLimited(e)) return false;
  if (e instanceof PageTimeout || e instanceof TimeoutError) return true;
  if (!(e instanceof BaseError)) return false;
  return (
    e.walk((x) => {
      if (x instanceof TimeoutError) return true;
      if (x instanceof HttpRequestError && x.status === 413) return true;
      const code = (x as { code?: unknown }).code;
      if (typeof code !== "number") return false;
      const text = `${(x as BaseError).shortMessage} ${(x as BaseError).details}`;
      if (NOT_THE_RANGE.test(text)) return false;
      if (code === -32005) return true;
      // -32602 (invalid params) and the providers' -32000 / -32614 limit signals count only when the text names a
      // range, limit or size.
      if (code === -32602 || code === -32000 || code === -32614) return RANGE_TEXT.test(text);
      return SPAN_TEXT.test(text);
    }) !== null
  );
}

/** Adaptive `eth_getLogs` paging (spec §6.3, D9). Never skips a block: a failed page leaves `from` where it was. */
export class LogPager {
  span: bigint;
  private clean = 0;
  private stuck = 0;
  private pauseMs = PAUSE_MS;

  constructor(private readonly o: PagerOptions) {
    this.span = o.initialSpan ?? LOG_SPAN_INITIAL;
  }

  async page(from: bigint, target: bigint): Promise<Page> {
    if (from > target) throw new RangeError(`page from ${from} is after the target ${target}`);
    let behind = 0;
    for (;;) {
      const to = from + this.span - 1n < target ? from + this.span - 1n : target;
      try {
        const logs = await this.fetch(from, to);
        this.stuck = 0;
        this.after(logs.length);
        return { from, to, logs };
      } catch (e) {
        if (isNodeBehind(e) && behind < BEHIND_TRIES) {
          behind += 1;
          await this.sleep(BEHIND_PAUSE_MS);
          continue;
        }
        if (!isPagingError(e)) throw e;
        this.o.log?.("warn", "getLogs page refused", {
          from,
          to,
          span: this.span,
          error: safeErrorText(e),
        });
        if (this.span > 1n) {
          this.span = half(this.span);
          this.clean = 0;
          const pause = this.pauseMs;
          this.pauseMs = Math.min(PAUSE_MAX_MS, pause * 2);
          await this.sleep(pause);
          continue;
        }
        this.stuck += 1;
        this.o.onUnpageable?.(from, this.stuck);
        await this.sleep(Math.min(60_000, 1_000 * 2 ** Math.min(this.stuck, 6)));
        throw new LogsUnpageableError(from);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return (this.o.sleep ?? Bun.sleep)(ms);
  }

  private after(n: number) {
    if (n >= NEAR_CAP_LOGS) {
      this.span = half(this.span);
      this.clean = 0;
      return;
    }
    this.pauseMs = PAUSE_MS;
    this.clean += 1;
    if (this.clean >= CLEAN_PAGES_TO_GROW) {
      const max = this.o.maxSpan ?? LOG_SPAN_MAX;
      this.span = this.span * 2n < max ? this.span * 2n : max;
      this.clean = 0;
    }
  }

  /** Every filter's logs over the range, and then those of `follow`. When one request fails or the time is up, all of them are
   *  aborted: nothing of a failed page is left running beside the next try. */
  private async fetch(from: bigint, to: bigint): Promise<Log[]> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PageTimeout()), this.o.timeoutMs ?? 20_000);
    });
    const all = (filters: LogFilter[]) =>
      mapLimit(
        filters.flatMap((f) => inParts(f, this.o.maxAddresses ?? LOG_ADDRESSES_MAX)),
        LOG_REQUESTS,
        (f) => {
          abort.signal.throwIfAborted();
          return this.o.getLogs(
            { address: f.address, events: f.events, fromBlock: from, toBlock: to },
            abort.signal,
          );
        },
      ).then((parts) => parts.flat());
    const work = async () => {
      const logs = await all(this.o.filters);
      return this.o.follow ? [...logs, ...(await all(this.o.follow(logs)))] : logs;
    };
    try {
      return await Promise.race([work(), limit]);
    } catch (e) {
      abort.abort();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** One filter for each `max` of its addresses; none for an empty list, which an RPC would take for "any address". */
export function inParts(f: LogFilter, max: number): LogFilter[] {
  if (!f.address) return [f];
  const parts: LogFilter[] = [];
  for (let i = 0; i < f.address.length; i += max)
    parts.push({ ...f, address: f.address.slice(i, i + max) });
  return parts;
}

const half = (s: bigint) => (s / 2n > 1n ? s / 2n : 1n);

/** Raw `eth_getLogs` with one topic-0 OR list; decoding is left to the caller. */
export function rawGetLogs(client: Pick<PublicClient, "request">): GetLogs {
  return async (q, signal) => {
    const params = {
      address: q.address,
      topics: [q.events.map((e) => toEventSelector(e))],
      fromBlock: numberToHex(q.fromBlock),
      toBlock: numberToHex(q.toBlock),
    };
    const raw = (await client.request(
      { method: "eth_getLogs", params: [params as never] },
      { signal },
    )) as RpcLog[];
    return raw.map((l) => formatLog(l));
  };
}
