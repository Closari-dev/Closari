// JSON-RPC for visitors: one request or a batch, each checked against the method list and answered in its own place.
import type { RateLimiter } from "@closari/api/limits";
import { type Logger, safeErrorText } from "@closari/service";
import type { Hex } from "viem";
import type { TestnetConfig } from "./config.ts";
import type { DayCount } from "./day-count.ts";
import { badParams, CODE, RpcError, refused } from "./errors.ts";
import { type LogRequest, METHODS } from "./methods.ts";
import { checkRawTx } from "./raw-tx.ts";
import type { Targets } from "./targets.ts";
import { type Budget, type Gate, newBudget, type Upstream } from "./upstream.ts";

export const BATCH_MAX = 20;
/** One HTTP request gives up after this long, so a batch cannot hold its place for minutes. */
const DEADLINE_MS = 20_000;
/** How far ahead of an account's next nonce a transaction may be: later ones would wait in the node for ever. */
const NONCE_AHEAD = 8;

export type RpcDeps = {
  cfg: Pick<
    TestnetConfig,
    | "rpcPerMinute"
    | "sendPerMinute"
    | "sendPerMinuteTotal"
    | "sendPerDay"
    | "sendPerDayTotal"
    | "logRangeMax"
    | "maxTxGas"
  >;
  node: Pick<Upstream, "request">;
  gate: Gate;
  limiter: RateLimiter;
  days: DayCount;
  targets: Pick<Targets, "check">;
  log: Logger;
  now: () => number;
};
export type RpcReply = { status: number; body: unknown; retryAfter?: number };

type Id = string | number | null;
type Item = { id: Id; method: string; params: readonly unknown[] } | { id: Id; error: RpcError };

const invalid = (why: string) => new RpcError(CODE.INVALID, `Invalid request: ${why}.`);
const fail = (id: Id, e: RpcError) => ({
  jsonrpc: "2.0",
  id,
  error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) },
});

function readId(v: unknown): Id | undefined {
  if (v === null) return null;
  if (typeof v === "string") return v.length <= 128 ? v : undefined;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function readItem(v: unknown): Item {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return { id: null, error: invalid("not a request object") };
  const o = v as Record<string, unknown>;
  // A request without an id asks for no answer; a visitor's client always has one.
  const id = Object.hasOwn(o, "id") ? readId(o.id) : undefined;
  if (id === undefined) return { id: null, error: invalid("the id is missing or not usable") };
  if (o.jsonrpc !== "2.0") return { id, error: invalid('jsonrpc must be "2.0"') };
  if (typeof o.method !== "string") return { id, error: invalid("the method must be text") };
  if (!METHODS.has(o.method))
    return { id, error: new RpcError(CODE.METHOD, "This method does not exist here.") };
  const params = o.params ?? [];
  if (!Array.isArray(params)) return { id, error: badParams("they must be a list") };
  return { id, method: o.method, params };
}

export async function handleRpc(
  d: RpcDeps,
  client: string,
  text: string | null,
): Promise<RpcReply> {
  const spend = (cost: number, sends: number): RpcReply | null => {
    const one = d.limiter.take(client, "rpc", d.cfg.rpcPerMinute, cost);
    if (!one.ok) return limited(one.retryAfter);
    if (sends === 0) return null;
    const mine = d.limiter.take(client, "send", d.cfg.sendPerMinute, sends);
    return mine.ok ? null : limited(mine.retryAfter);
  };
  if (text === null)
    return (
      spend(1, 0) ?? {
        status: 413,
        body: fail(null, new RpcError(CODE.LIMIT, "The request is too large.")),
      }
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return spend(1, 0) ?? { status: 200, body: fail(null, new RpcError(CODE.PARSE, "Not JSON.")) };
  }
  const batch = Array.isArray(parsed);
  const list = batch ? (parsed as unknown[]) : [parsed];
  if (list.length === 0 || list.length > BATCH_MAX)
    return (
      spend(1, 0) ?? {
        status: 200,
        body: fail(null, invalid(`a batch holds 1 to ${BATCH_MAX} requests`)),
      }
    );
  const items = list.map(readItem);
  let cost = 0;
  let sends = 0;
  for (const i of items) {
    cost += "error" in i ? 1 : (METHODS.get(i.method)?.cost ?? 1);
    if ("method" in i && i.method === "eth_sendRawTransaction") sends += 1;
  }
  const over = spend(cost, sends);
  if (over) return over;

  const budget = newBudget();
  const deadline = d.now() + DEADLINE_MS;
  const out: unknown[] = [];
  // One after the other: a batch takes one place at the node, and shares one answer size.
  for (const i of items) {
    if ("error" in i) {
      out.push(fail(i.id, i.error));
      continue;
    }
    try {
      const result = await d.gate.run(client, async () => {
        if (d.now() > deadline)
          throw new RpcError(CODE.LIMIT, "The test network is busy. Try again in a moment.");
        return answer(d, client, i.method, i.params, budget);
      });
      out.push({ jsonrpc: "2.0", id: i.id, result });
    } catch (e) {
      if (!(e instanceof RpcError))
        d.log("error", "rpc request failed", { method: i.method, error: safeErrorText(e) });
      out.push(
        fail(i.id, e instanceof RpcError ? e : new RpcError(CODE.INTERNAL, "The request failed.")),
      );
    }
  }
  return { status: 200, body: batch ? out : out[0] };
}

function limited(retryAfter: number): RpcReply {
  return {
    status: 429,
    body: fail(null, new RpcError(CODE.LIMIT, "Too many requests. Try again in a moment.")),
    retryAfter,
  };
}

async function answer(
  d: RpcDeps,
  client: string,
  method: string,
  params: readonly unknown[],
  budget: Budget,
): Promise<unknown> {
  const spec = METHODS.get(method);
  if (!spec) throw new RpcError(CODE.METHOD, "This method does not exist here.");
  const plan = spec.plan(params, { maxTxGas: d.cfg.maxTxGas });
  if (plan.kind === "local") return plan.result;
  if (plan.kind === "forward") return d.node.request(method, plan.params, budget);
  if (plan.kind === "logs") return logs(d, plan.request, budget);
  return send(d, client, plan.raw);
}

async function logs(d: RpcDeps, q: LogRequest, budget: Budget): Promise<unknown> {
  const rest = {
    ...(q.address ? { address: q.address } : {}),
    ...(q.topics ? { topics: q.topics } : {}),
  };
  if (q.blockHash)
    return d.node.request("eth_getLogs", [{ blockHash: q.blockHash, ...rest }], budget);
  const head = BigInt((await d.node.request("eth_blockNumber", [])) as string);
  const from = q.range.from === "head" ? head : q.range.from;
  const asked = q.range.to === "head" ? head : q.range.to;
  if (from > asked && q.range.to !== "head") throw badParams("fromBlock is after toBlock");
  const to = asked < head ? asked : head;
  if (to - from + 1n > BigInt(d.cfg.logRangeMax))
    throw new RpcError(
      CODE.LIMIT,
      `The block range is too large: at most ${d.cfg.logRangeMax} blocks in one request.`,
    );
  if (from > to) return [];
  const span = { fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` };
  return d.node.request("eth_getLogs", [{ ...span, ...rest }], budget);
}

async function send(d: RpcDeps, client: string, raw: Hex): Promise<unknown> {
  const tx = await checkRawTx(raw, d.cfg.maxTxGas);
  await d.targets.check(tx.to, tx.data);
  const next = Number(await d.node.request("eth_getTransactionCount", [tx.from, "pending"]));
  if (tx.nonce > next + NONCE_AHEAD)
    throw refused(`its nonce is too high; the next one is ${next}`);
  const balance = BigInt((await d.node.request("eth_getBalance", [tx.from, "latest"])) as string);
  // The node's own words, which wallets and the site know.
  if (balance < tx.cost) throw refused("insufficient funds for gas * price + value");
  // These limits count only what would be sent: junk must not use up what all visitors share.
  const day = d.days.take(client, d.cfg.sendPerDay, d.cfg.sendPerDayTotal);
  if (day === "client")
    throw new RpcError(CODE.LIMIT, "This connection has sent its transactions for today.");
  if (day === "all")
    throw new RpcError(
      CODE.LIMIT,
      "The test network has taken today's transactions. Come back tomorrow.",
    );
  const all = d.limiter.take("*", "send", d.cfg.sendPerMinuteTotal, 1);
  if (!all.ok) throw new RpcError(CODE.LIMIT, "The test network is busy. Try again in a minute.");
  return d.node.request("eth_sendRawTransaction", [tx.raw]);
}
