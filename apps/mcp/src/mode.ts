// Mode selection (spec D32) and its reporting (D35). `api`: the API only. `recovery`: the chain only; the API is never
// called. `auto`: the API, then the chain when the API is unreachable or timed out (after the client's read retry) and
// the chain is configured.
import { type ApiClient, ApiFailure } from "./api/client.ts";
import { MCP_MESSAGES, MODE_REASON_API_DOWN } from "./copy.ts";
import type { ToolDeps, ToolOutput } from "./tools/define.ts";

export type Mode = "api" | "recovery";
export type ModeRun<T> = { api?: () => Promise<T>; chain?: () => Promise<T> };
export type ModeResult<T> = { mode: Mode; value: T; reason?: string };

/** The API failures that move auto mode to the chain. Every other code is the API's answer and stands. */
export const FALLBACK_CODES: readonly string[] = ["API_UNREACHABLE", "API_TIMEOUT"];

const failure = (code: keyof typeof MCP_MESSAGES) => new ApiFailure(code, MCP_MESSAGES[code], 0);

/** Runs the API or the chain path as the configured mode says. A tool with only a chain path (it has no API
 *  counterpart, such as unstaking) runs on the chain in every mode. */
export async function withMode<T>(
  deps: Pick<ToolDeps, "cfg" | "chain">,
  run: ModeRun<T>,
): Promise<ModeResult<T>> {
  const onChain = async (chain: () => Promise<T>, reason?: string): Promise<ModeResult<T>> => {
    if (!deps.chain) throw failure("CHAIN_NOT_CONFIGURED");
    const value = await chain();
    return { mode: "recovery", value, ...(reason ? { reason } : {}) };
  };
  if (!run.api) {
    if (!run.chain) throw new Error("withMode needs an api or a chain path");
    return onChain(run.chain);
  }
  if (deps.cfg.mode === "recovery") {
    if (!run.chain) throw failure("RECOVERY_UNSUPPORTED");
    return onChain(run.chain);
  }
  if (deps.cfg.mode === "api") return { mode: "api", value: await run.api() };
  try {
    return { mode: "api", value: await run.api() };
  } catch (e) {
    if (
      e instanceof ApiFailure &&
      FALLBACK_CODES.includes(e.code) &&
      run.chain !== undefined &&
      deps.chain !== null
    )
      return onChain(run.chain, MODE_REASON_API_DOWN);
    throw e;
  }
}

/** withMode for a tool body: the output carries the mode in effect and, under auto, why. */
export async function withModeOutput(
  deps: Pick<ToolDeps, "cfg" | "chain">,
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
