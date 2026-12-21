import { proof } from "@closari/core";
import { z } from "zod";
import type { Settlement } from "../api/types.ts";
import { FIELD, plural, SETTLEMENT_TEXT as ST, VERIFY_FAILED } from "../copy.ts";
import { defineTool, READ, zDate, zTicker } from "./define.ts";

type Rpc = "none" | "current" | "archive";

export type LocalVerification = {
  level: number | null;
  ok: boolean;
  /** null when core's verifier ran no recompute (a malformed record). */
  recomputeOk: boolean | null;
  matchesServer: boolean;
  /** "none" on the record alone, "current" through the chain reader. */
  rpc: Rpc;
  notes: string[];
  checks: Record<string, boolean>;
  markets: unknown[];
  verifier: string;
};

type ServerView = { level: number; ok: boolean; recomputeOk: boolean | null } | null;
type LocalView = { level: number; ok: boolean; recomputeOk: boolean | null; rpc: Rpc };

/**
 * Whether the server's verification agrees with this run, compared up to the level this run could reach: level 1
 * on the record alone, level 2 with a chain reader. This server never reads at the settlement block (level 3).
 */
export function matchesServer(server: ServerView, local: LocalView): boolean {
  if (server === null) return false;
  const reach = local.rpc === "none" ? 1 : 2;
  if (Math.min(server.level, reach) !== local.level) return false;
  if (server.recomputeOk !== local.recomputeOk) return false;
  return server.level > reach || server.ok === local.ok;
}

/** Spec D13 and the Chainlink settlement spec (C21): core's verifier on the served record, on the record alone or,
 *  with the chain reader of CLOSARI_RPC_URL, against the asset's Chainlink proxy at the latest block. */
export async function localVerification(
  data: Settlement,
  reader?: proof.ChainReader,
): Promise<LocalVerification> {
  const { summary: _summary, ...bundle } = data;
  try {
    const v = await proof.verifyBundle(bundle as unknown as proof.Bundle, reader);
    return {
      level: v.level,
      ok: v.ok,
      recomputeOk: v.recomputeOk,
      matchesServer: matchesServer(data.verification, v),
      rpc: v.rpc,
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
      rpc: reader ? "current" : "none",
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
  async run({ api, chain }, i) {
    const r = await api.settlement(i.ticker.toUpperCase(), i.date);
    const d = r.data;
    const c = d.close;
    const roundPart = c.round ? `, Chainlink round ${c.round.roundId}` : `, ${ST.noRound}`;
    const voidPart = c.dayVoid !== "NONE" ? `, day void ${c.dayVoid}` : "";
    const head = `${d.ticker} settlement for ${d.date}: ${c.final ? "final" : "not final"}${roundPart}${voidPart}`;
    if (!(i.verify ?? true)) return { summary: `${head}.`, data: d, meta: r.meta };
    const lv = await localVerification(d, chain?.proofReader());
    const failed = Object.values(lv.checks).filter((x) => !x).length;
    const where = lv.rpc === "none" ? ST.onRecord : ST.againstChain;
    const tail =
      lv.level === null
        ? VERIFY_FAILED
        : `checked here at level ${lv.level} ${where}: ${lv.ok ? ST.checksPassed : failed > 0 ? plural(failed, ST.checkFailed, ST.checksFailed) : ST.checksFailed}; ${lv.recomputeOk === null ? ST.notRecomputed : lv.recomputeOk ? ST.recomputes : ST.noRecompute}; ${d.verification === null ? ST.noServer : lv.matchesServer ? ST.matches : ST.mismatch}`;
    return {
      summary: `${head}; ${tail}.`,
      data: d,
      meta: r.meta,
      extra: { localVerification: lv },
    };
  },
});
