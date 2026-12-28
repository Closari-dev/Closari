// How many requests the hosted server works on at once. A request keeps its place until its answer has been read to the end,
// so answers cannot pile up in memory; one that nobody goes on reading is dropped.
import { bigOf } from "./cidr.ts";

/** Requests of one visitor, and of everybody together, that are being answered or whose answer is still being read. */
export const PER_VISITOR = 8;
export const IN_ALL = 32;
/** How long the next part of an answer waits for its reader. */
export const UNREAD_MS = 10_000;

/** One visitor: an IPv4 address, or the /64 that an IPv6 user has to themselves. */
export function visitorOf(ip: string): string {
  const x = bigOf(ip);
  return x?.v6 ? `${(x.n >> 64n).toString(16)}/64` : ip;
}

export type Refused = "visitor" | "all";

export class Places {
  private readonly held = new Map<string, number>();
  private count = 0;
  constructor(
    private readonly perVisitor = PER_VISITOR,
    private readonly inAll = IN_ALL,
    private readonly unreadMs = UNREAD_MS,
  ) {}

  /** A place, as the function that gives it back (once, however often it is called), or why there is none. */
  take(visitor: string): (() => void) | Refused {
    const mine = this.held.get(visitor) ?? 0;
    if (mine >= this.perVisitor) return "visitor";
    if (this.count >= this.inAll) return "all";
    this.held.set(visitor, mine + 1);
    this.count += 1;
    let isHeld = true;
    return () => {
      if (!isHeld) return;
      isHeld = false;
      this.count -= 1;
      const left = (this.held.get(visitor) ?? 1) - 1;
      if (left > 0) this.held.set(visitor, left);
      else this.held.delete(visitor);
    };
  }

  /** The answer, which gives the place back when it has been read, when its reader leaves, or when nobody reads on. */
  until(res: Response, leave: () => void): Response {
    if (res.body === null) {
      leave();
      return res;
    }
    const reader = res.body.getReader();
    const { unreadMs } = this;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (why?: unknown) => {
      clearTimeout(timer);
      leave();
      if (why !== undefined) reader.cancel(why).catch(() => {});
    };
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          clearTimeout(timer);
          try {
            const { done, value } = await reader.read();
            if (done) {
              end();
              c.close();
              return;
            }
            c.enqueue(value);
            timer = setTimeout(() => {
              const why = new Error("the answer was not read");
              end(why);
              c.error(why);
            }, unreadMs);
          } catch (e) {
            end();
            c.error(e);
          }
        },
        cancel: (why) => end(why ?? "the reader left"),
      },
      { highWaterMark: 0 },
    );
    return new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }
}
