import type { CallToolResult } from "@modelcontextprotocol/server";
import { ApiFailure } from "./api/client.ts";
import { ERROR_HINTS, MCP_MESSAGES, RECOVERY_PREFIX } from "./copy.ts";
import type { ModeTag } from "./mode.ts";
import { UnitError } from "./units.ts";

export class ToolInputError extends Error {
  constructor(
    readonly field: string,
    readonly issue: string,
  ) {
    super(`${field}: ${issue}`);
    this.name = "ToolInputError";
  }
}

/** chainFailure's `absent` flag is for the settlement verifier only, never tool output. */
function shown(d: Record<string, unknown>): Record<string, unknown> {
  const { absent: _absent, ...rest } = d;
  return rest;
}

type ErrorView = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  hint?: string;
  retryAfter?: number;
};

function view(e: unknown): ErrorView {
  if (e instanceof ApiFailure) {
    const hint = e.hint ?? (ERROR_HINTS as Partial<Record<string, string>>)[e.code];
    return {
      code: e.code,
      message: e.message,
      ...(e.details ? { details: shown(e.details) } : {}),
      ...(hint ? { hint } : {}),
      ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}),
    };
  }
  if (e instanceof ToolInputError || e instanceof UnitError)
    return {
      code: "BAD_INPUT",
      message: MCP_MESSAGES.BAD_INPUT,
      details: { field: e.field, issue: e.issue },
    };
  return { code: "INTERNAL", message: MCP_MESSAGES.INTERNAL };
}

/** A tool result with isError (spec D7). Never carries an upstream message, URL or stack. With `m` (D35), the mode
 *  and its reason join structuredContent, and a recovery-mode text starts with "[recovery mode]". */
export function toolError(e: unknown, m?: ModeTag): CallToolResult {
  const v = view(e);
  const prefix =
    m?.mode === "recovery" ? `${RECOVERY_PREFIX} ${m.reason ? `${m.reason}. ` : ""}` : "";
  const lines = [`${prefix}${v.code}: ${v.message}`];
  if (v.retryAfter) lines.push(`Retry after ${v.retryAfter} s.`);
  if (v.hint) lines.push(v.hint);
  if (v.details) lines.push(JSON.stringify(v.details));
  return {
    isError: true,
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      error: v,
      ...(m ? { mode: m.mode, ...(m.reason ? { modeReason: m.reason } : {}) } : {}),
    },
  };
}
