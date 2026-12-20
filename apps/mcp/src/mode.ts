// Mode selection (spec D32) and its reporting (D35). `api`: the API only. `recovery`: the chain only; the API is never
// called. `auto`: the API, then the chain when the API is down (unreachable, timed out after the client's read retry,
// or a gateway answering for it) and the chain is configured; after such a fallback the API is skipped for a while.
// A run can ignore that skip (`ignoreBreaker`): a buy always asks the API, so one caller's outage never refuses
// another caller's buy.
import { type ApiClient, ApiFailure } from "./api/client.ts";
import { MCP_MESSAGES, MODE_REASON_API_DOWN, MODE_REASON_API_DOWN_RECENT } from "./copy.ts";
import type { ToolDeps, ToolOutput } from "./tools/define.ts";

export type Mode = "api" | "recovery";
export type ModeRun<T> = {
  api?: () => Promise<T>;
  chain?: () => Promise<T>;
  /** Auto mode: try the API even while the breaker is open; the chain runs only when this call finds the API down. */
  ignoreBreaker?: boolean;
};
export type ModeResult<T> = { mode: Mode; value: T; reason?: string };
export type ModeTag = { mode: Mode; reason?: string };
export type ModeDeps = Pick<ToolDeps, "cfg" | "chain" | "breaker" | "now">;

/** The client failures that mean the API is down: they move auto mode to the chain. */
export const FALLBACK_CODES: readonly string[] = ["API_UNREACHABLE", "API_TIMEOUT"];
/** A body that is not the API's (API_BAD_RESPONSE) with one of these statuses is a gateway in front of a dead API. */
export const GATEWAY_STATUSES: readonly number[] = [502, 503, 504];
/** Seconds the API is skipped after a fallback. */
export const BREAKER_SECONDS = 60;

/** True when the failure says the API is down. An error the API itself sent (GEO_BLOCKED, RATE_LIMITED, …) is its
 *  answer, whatever the status, and never counts. */
export function isApiDown(e: unknown): boolean {
  if (!(e instanceof ApiFailure)) return false;
  if (FALLBACK_CODES.includes(e.code)) return true;
  return e.code === "API_BAD_RESPONSE" && GATEWAY_STATUSES.includes(e.status);
}

/** Auto mode's circuit breaker: one per process, shared by every request. Times are unix seconds. */
export class ApiBreaker {
  private until = 0;
  constructor(readonly seconds = BREAKER_SECONDS) {}
  open(now: number) {
    this.until = now + this.seconds;
  }
  isOpen(now: number) {
    return now < this.until;
  }
}

const tags = new WeakMap<object, ModeTag>();
/** Marks an error with the mode it was thrown in (D35: every result, errors included, carries the mode). */
export function tagMode<E>(e: E, tag: ModeTag): E {
  if (typeof e === "object" && e !== null) tags.set(e, tag);
  return e;
}
/** The mode an error was thrown in, when withMode tagged it. */
export const errorMode = (e: unknown): ModeTag | undefined =>
  typeof e === "object" && e !== null ? tags.get(e) : undefined;

const failure = (code: keyof typeof MCP_MESSAGES) => new ApiFailure(code, MCP_MESSAGES[code], 0);

async function runIn<T>(tag: ModeTag, f: () => Promise<T>): Promise<ModeResult<T>> {
  try {
    return { ...tag, value: await f() };
  } catch (e) {
    throw tagMode(e, tag);
  }
}

/** Runs the API or the chain path as the configured mode says. A tool with only a chain path (it has no API
 *  counterpart, such as unstaking) runs on the chain in every mode. Failures are tagged with the mode (errorMode). */
export async function withMode<T>(deps: ModeDeps, run: ModeRun<T>): Promise<ModeResult<T>> {
  const onChain = (chain: () => Promise<T>, reason?: string) => {
    const tag: ModeTag = { mode: "recovery", ...(reason ? { reason } : {}) };
    if (!deps.chain) return Promise.reject(tagMode(failure("CHAIN_NOT_CONFIGURED"), tag));
    return runIn(tag, chain);
  };
  if (!run.api) {
    if (!run.chain) throw new Error("withMode needs an api or a chain path");
    return onChain(run.chain);
  }
  if (deps.cfg.mode === "recovery") {
    if (!run.chain) throw tagMode(failure("RECOVERY_UNSUPPORTED"), { mode: "recovery" });
    return onChain(run.chain);
  }
  if (deps.cfg.mode === "api") return runIn({ mode: "api" }, run.api);
  const canFallBack = run.chain !== undefined && deps.chain !== null;
  const now = deps.now ? deps.now() : Math.floor(Date.now() / 1000);
  if (canFallBack && !run.ignoreBreaker && deps.breaker.isOpen(now))
    return onChain(run.chain as () => Promise<T>, MODE_REASON_API_DOWN_RECENT);
  try {
    return { mode: "api", value: await run.api() };
  } catch (e) {
    if (canFallBack && isApiDown(e)) {
      deps.breaker.open(now);
      return onChain(run.chain as () => Promise<T>, MODE_REASON_API_DOWN);
    }
    throw tagMode(e, { mode: "api" });
  }
}

/** withMode for a tool body: the output carries the mode in effect and, under auto, why. */
export async function withModeOutput(
  deps: ModeDeps,
  run: ModeRun<ToolOutput>,
): Promise<ToolOutput> {
  const r = await withMode(deps, run);
  return { ...r.value, mode: r.mode, ...(r.reason ? { modeReason: r.reason } : {}) };
}

/** Recovery mode's API client: every call is refused with RECOVERY_UNSUPPORTED, so a tool without a chain path never
 *  reaches the API (D32: in recovery mode the API is never called). */
export function refuseApi(api: ApiClient): ApiClient {
  return new Proxy(api, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? () => Promise.reject(failure("RECOVERY_UNSUPPORTED")) : v;
    },
  });
}
