import type { Logger } from "@closari/service";
import type { CallToolResult, McpServer, ToolAnnotations } from "@modelcontextprotocol/server";
import { getAddress } from "viem";
import { z } from "zod";
import type { ApiClient } from "../api/client.ts";
import type { Meta } from "../api/types.ts";
import type { ChainReader } from "../chain/reader.ts";
import type { McpConfig } from "../config.ts";
import {
  DISPLAY_NOTE,
  FIELD,
  RECOVERY_PREFIX,
  RULE_TEXT,
  TOOL_TEXT,
  type ToolName,
} from "../copy.ts";
import { toolError } from "../errors.ts";
import { type ApiBreaker, errorMode, type Mode } from "../mode.ts";
import { AMOUNT_RE } from "../units.ts";

export type ToolDeps = {
  api: ApiClient;
  cfg: McpConfig;
  log: Logger;
  /** The chain reader (D33) when CLOSARI_RPC_URL and CLOSARI_FACTORY are set; built once per process. */
  chain: ChainReader | null;
  /** Auto mode's circuit breaker (D32); one per process. */
  breaker: ApiBreaker;
  /** Unix seconds; injectable so tests can pin the clock. */
  now?: () => number;
};
export const nowOf = (d: ToolDeps) => (d.now ?? (() => Math.floor(Date.now() / 1000)))();
export type ToolOutput = {
  summary: string;
  data: unknown;
  meta?: Meta;
  display?: Record<string, unknown>;
  nextSteps?: string[];
  extra?: Record<string, unknown>;
  /** D35: the mode that produced this result; "api" when absent. */
  mode?: Mode;
  /** Why auto mode used the chain (D32). */
  modeReason?: string;
};
export type ToolDef<S extends z.ZodObject> = {
  name: ToolName;
  input: S;
  annotations: ToolAnnotations;
  run(deps: ToolDeps, input: z.output<S>): Promise<ToolOutput>;
};
export const defineTool = <S extends z.ZodObject>(d: ToolDef<S>): ToolDef<S> => d;

export const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
export const WRITE: ToolAnnotations = { readOnlyHint: false, openWorldHint: true };

export const zAddress = (text: string) =>
  z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .transform((a) => getAddress(a))
    .describe(text);
export const zDate = (text: string) =>
  z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.number().int().min(0)]).describe(text);
export const zAmount = (text: string) => z.string().regex(AMOUNT_RE).describe(text);
export const zOutcome = z.number().int().min(0).max(7).describe(FIELD.outcome);
export const zSide = z.enum(["buy", "sell"]).default("buy").describe(FIELD.side);
export const zHex32 = (text: string) =>
  z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .transform((h) => h.toLowerCase() as `0x${string}`)
    .describe(text);
export const zSignature = z
  .string()
  .regex(/^0x[0-9a-fA-F]{130}$/)
  .transform((h) => h.toLowerCase() as `0x${string}`)
  .describe(FIELD.signature);
export const zTicker = z
  .string()
  .regex(/^[A-Za-z0-9.]{1,12}$/)
  .describe(FIELD.ticker);

const json = (v: unknown) =>
  JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x), 2);

/** Spec §6: structuredContent {data, meta, display?, nextSteps?, ...extra, mode, modeReason?}; text = summary + the
 *  same JSON. D35: a recovery-mode summary starts with "[recovery mode]" and the reason when there is one. */
export function toolResult(out: ToolOutput): CallToolResult {
  const mode: Mode = out.mode ?? "api";
  const sc: Record<string, unknown> = {
    data: out.data,
    ...(out.meta ? { meta: out.meta } : {}),
    ...(out.display ? { display: { ...out.display, note: DISPLAY_NOTE } } : {}),
    ...(out.nextSteps?.length ? { nextSteps: out.nextSteps } : {}),
    ...(out.extra ?? {}),
    mode,
    ...(out.modeReason ? { modeReason: out.modeReason } : {}),
  };
  const text = json(sc);
  const summary =
    mode === "recovery"
      ? `${RECOVERY_PREFIX} ${out.modeReason ? `${out.modeReason}. ` : ""}${out.summary}`
      : out.summary;
  return {
    content: [{ type: "text", text: `${summary}\n\n${text}` }],
    structuredContent: JSON.parse(text),
  };
}

export function registerTool<S extends z.ZodObject>(
  server: McpServer,
  deps: ToolDeps,
  def: ToolDef<S>,
): void {
  const t = TOOL_TEXT[def.name];
  const cb = async (input: z.output<S>): Promise<CallToolResult> => {
    const started = performance.now();
    const ms = () => Math.round(performance.now() - started);
    try {
      const out = await def.run(deps, input);
      deps.log("info", "tool", { tool: def.name, ms: ms(), code: "OK" });
      return toolResult(out);
    } catch (e) {
      // D35: errors carry the mode too; outside withMode it is the configured one.
      const r = toolError(
        e,
        errorMode(e) ?? { mode: deps.cfg.mode === "recovery" ? "recovery" : "api" },
      );
      const code = (r.structuredContent as { error: { code: string } }).error.code;
      deps.log(code === "INTERNAL" ? "error" : "info", "tool", {
        tool: def.name,
        ms: ms(),
        code,
        ...(code === "INTERNAL" && e instanceof Error ? { error: e.name } : {}),
      });
      return r;
    }
  };
  server.registerTool(
    def.name,
    {
      title: t.title,
      description: `${t.description} ${RULE_TEXT}`,
      inputSchema: def.input,
      annotations: def.annotations,
    },
    cb as never,
  );
}
