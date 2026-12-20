import { proof } from "@closari/core";
import { z } from "zod";
import type { Settlement } from "../api/types.ts";
import { FIELD, VERIFY_FAILED } from "../copy.ts";
import { defineTool, READ, zDate, zTicker } from "./define.ts";

export type LocalVerification = {
  level: number | null;
  ok: boolean;
  recomputeOk: boolean;
  matchesServer: boolean;
  notes: string[];
  checks: Record<string, boolean>;
  markets: unknown[];
  verifier: string;
};

/** Spec D13: core's offline verifier on the served bundle, compared with the server's own verification. */
export async function localVerification(data: Settlement): Promise<LocalVerification> {
  const { summary: _summary, ...bundle } = data;
  const server = data.verification;
  try {
    const v = await proof.verifyBundle(bundle as unknown as proof.Bundle);
    const matches =
      server !== null &&
      server.level === v.level &&
      server.ok === v.ok &&
      server.recomputeOk === v.recomputeOk;
    return {
      level: v.level,
      ok: v.ok,
      recomputeOk: v.recomputeOk,
      matchesServer: matches,
      notes: v.notes,
      checks: v.checks,
      markets: v.markets,
      verifier: proof.VERIFIER_VERSION,
    };
  } catch {
    return {
      level: null,
      ok: false,
      recomputeOk: false,
      matchesServer: false,
      notes: [VERIFY_FAILED],
      checks: {},
      markets: [],
      verifier: proof.VERIFIER_VERSION,
    };
  }
}

export const getSettlement = defineTool({
  name: "closari_get_settlement",
  input: z.object({
    ticker: zTicker,
    date: zDate(FIELD.date),
    verify: z.boolean().optional().describe(FIELD.verify),
  }),
  annotations: READ,
  async run({ api }, i) {
    const r = await api.settlement(i.ticker.toUpperCase(), i.date);
    const d = r.data;
    const close = d.close as { tier?: string; final?: boolean; dayVoid?: string };
    const voidPart = close.dayVoid && close.dayVoid !== "NONE" ? `, day void ${close.dayVoid}` : "";
    const head = `${d.ticker} settlement for ${d.date}: tier ${close.tier ?? "unknown"}, ${close.final ? "final" : "not final"}${voidPart}`;
    if (!(i.verify ?? true)) return { summary: `${head}.`, data: d, meta: r.meta };
    const lv = await localVerification(d);
    const tail =
      lv.level === null
        ? VERIFY_FAILED
        : `verified here at level ${lv.level}, ${lv.matchesServer ? "matching the server" : "which does not match the server"}`;
    return {
      summary: `${head}; ${tail}.`,
      data: d,
      meta: r.meta,
      extra: { localVerification: lv },
    };
  },
});
