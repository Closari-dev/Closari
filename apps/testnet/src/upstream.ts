import { safeErrorText } from "@closari/service";
import { CODE, RpcError } from "./errors.ts";

/** Largest answer taken from the node for one HTTP request of a visitor, a batch included. */
export const ANSWER_MAX_BYTES = 3_000_000;
const TIMEOUT_MS = 10_000;

/** What is left of the answer size a request may use. */
export type Budget = { bytes: number };
export const newBudget = (): Budget => ({ bytes: ANSWER_MAX_BYTES });

const noAnswer = () => new RpcError(CODE.UPSTREAM, "The test network does not answer. Try again.");
const tooLarge = () =>
  new RpcError(CODE.LIMIT, "The answer is too large. Ask for less, for example a smaller range.");

/** Reads a body up to `max` bytes; null when it is longer. */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** The node. Its address never leaves this class: a failure becomes a fixed text. */
export class Upstream {
  private id = 0;
  constructor(
    private readonly url: string,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  /** The result, or an RpcError. The visitor's own disconnect is not passed on: the node would go on working on the
   *  call while the gateway counted it as finished. */
  async request(method: string, params: unknown[], budget = newBudget()): Promise<unknown> {
    let bytes: Uint8Array | null;
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: "error",
      });
      bytes = await readCapped(res.body, budget.bytes);
    } catch {
      throw noAnswer();
    }
    if (bytes === null) throw tooLarge();
    budget.bytes -= bytes.length;
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw noAnswer();
    }
    if (typeof body !== "object" || body === null) throw noAnswer();
    const { error, result } = body as { error?: unknown; result?: unknown };
    if (error !== undefined && error !== null) throw nodeError(error);
    if (result === undefined) throw noAnswer();
    return result;
  }
}

/** The node's own error: its code, its message cut and without anything like a URL, and revert data. */
function nodeError(e: unknown): RpcError {
  const x = (typeof e === "object" && e !== null ? e : {}) as Record<string, unknown>;
  const code = Number.isInteger(x.code) ? (x.code as number) : CODE.INTERNAL;
  const text = typeof x.message === "string" ? x.message : "The request failed.";
  const data = typeof x.data === "string" && /^0x[0-9a-fA-F]*$/.test(x.data) ? x.data : undefined;
  return new RpcError(code, safeErrorText({ shortMessage: text }), data);
}

/**
 * How many requests work on the node at once, over all visitors, and how many may wait. A visitor holds at most a
 * share of both, so one alone cannot fill the queue.
 */
export class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly held = new Map<string, number>();
  constructor(
    private readonly maxActive: number,
    private readonly maxWaiting = 200,
    private readonly maxPerClient = 24,
  ) {}

  async run<T>(client: string, fn: () => Promise<T>): Promise<T> {
    const mine = this.held.get(client) ?? 0;
    if (mine >= this.maxPerClient || this.waiting.length >= this.maxWaiting)
      throw new RpcError(CODE.LIMIT, "The test network is busy. Try again in a moment.");
    this.held.set(client, mine + 1);
    try {
      // A freed place goes straight to the longest waiter, which keeps `active` as it is.
      if (this.active >= this.maxActive) await new Promise<void>((go) => this.waiting.push(go));
      else this.active += 1;
      try {
        return await fn();
      } finally {
        const next = this.waiting.shift();
        if (next) next();
        else this.active -= 1;
      }
    } finally {
      const left = (this.held.get(client) ?? 1) - 1;
      if (left > 0) this.held.set(client, left);
      else this.held.delete(client);
    }
  }
}
