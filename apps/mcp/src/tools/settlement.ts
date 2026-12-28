import { proof, settlement } from "@closari/core";
import { z } from "zod";
import { isIncomplete, type Settlement } from "../api/types.ts";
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
  /** True only when this run read the Chainlink feed (every chain check ran, or one ran and failed); false on the
   *  record alone or when the feed reads failed (the notes say which). */
  chainRead: boolean;
  /** Why nothing was read through a configured RPC: it did not answer for its latest block, or that block is before
   *  the settlement block. */
  chainUnread: proof.ChainUnread | null;
  notes: string[];
  checks: Record<string, boolean>;
  markets: unknown[];
  verifier: string;
};

type ServerView = { level: number; ok: boolean; recomputeOk: boolean | null } | null;
type LocalView = {
  level: number;
  ok: boolean;
  recomputeOk: boolean | null;
  rpc: Rpc;
  /** The run's checks; without them a chain run counts as having read the feed. */
  checks?: Record<string, boolean>;
};

const CHAIN_CHECKS = ["chain.round", "chain.after", "chain.phase"];

/** The level a run could reach: 2 only when it read the feed (every chain check ran, or one ran and failed). A
 *  chain run whose reads failed reached no further than the record alone. */
export function reachOf(local: Pick<LocalView, "rpc" | "checks">): 1 | 2 {
  if (local.rpc === "none") return 1;
  const c = local.checks;
  if (!c) return 2;
  const ran = CHAIN_CHECKS.every((n) => n in c);
  const failed = Object.entries(c).some(([k, v]) => k.startsWith("chain.") && !v);
  return ran || failed ? 2 : 1;
}

/** Why the server's verification and this run do not agree, or null (core's rule), compared up to the level this run
 *  could reach. This server never reads at the settlement block (level 3). */
const difference = (server: NonNullable<ServerView>, local: LocalView) =>
  settlement.verificationDifference(server, local, reachOf(local));

/** Whether the server's verification agrees with this run; a server without one never does. */
export function matchesServer(server: ServerView, local: LocalView): boolean {
  return server !== null && difference(server, local) === null;
}

/** The summary's word on the server's verification. A check that failed there above this run's reach is said as such:
 *  this run cannot repeat it, so it neither matches nor disagrees. */
function serverText(server: ServerView, local: LocalView): string {
  if (server === null) return ST.noServer;
  const d = difference(server, local);
  if (d === null) return ST.matches;
  return d === "serverFailed" ? ST.serverFailed : ST.mismatch;
}

/** The longest wait for the whole chain part of a check; past it the result is the record's own. */
export const CHAIN_CHECK_TIMEOUT_MS = 5_000;

/** The reader with one deadline over all its reads together. Past it every read, waiting or new, fails, so the
 *  verifier leaves the checks that needed it unrun, with a note; a check that already failed stays failed. */
function withDeadline(
  r: proof.ChainReader,
  ms: number,
): { reader: proof.ChainReader; stop(): void } {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      reject(Object.assign(new Error(), { shortMessage: `no answer within ${ms / 1_000} s` }));
    }, ms);
  });
  deadline.catch(() => {}); // it can pass while no read is waiting
  const within = <T>(read: () => Promise<T>): Promise<T> =>
    late ? deadline : Promise.race([read(), deadline]);
  const market = r.marketState?.bind(r);
  return {
    reader: {
      archive: r.archive,
      getRoundData: (feed, id, block) => within(() => r.getRoundData(feed, id, block)),
      latestRoundData: (feed, block) => within(() => r.latestRoundData(feed, block)),
      tokenState: (token, block) => within(() => r.tokenState(token, block)),
      ...(market && { marketState: (m, block) => within(() => market(m, block)) }),
      blockNumber: () => within(() => r.blockNumber()),
    },
    stop: () => clearTimeout(timer),
  };
}

/** Spec D13 and the Chainlink settlement spec (C21): core's verifier on the served record, on the record alone or,
 *  with the chain reader of CLOSARI_RPC_URL, against the asset's Chainlink proxy at the latest block. A silent RPC
 *  holds it up for CHAIN_CHECK_TIMEOUT_MS at most. */
export async function localVerification(
  data: Settlement,
  reader?: proof.ChainReader,
): Promise<LocalVerification> {
  const { summary: _summary, ...bundle } = data;
  const capped = reader && withDeadline(reader, CHAIN_CHECK_TIMEOUT_MS);
  try {
    const v = await proof.verifyBundle(bundle as unknown as proof.Bundle, capped?.reader);
    return {
      level: v.level,
      ok: v.ok,
      recomputeOk: v.recomputeOk,
      matchesServer: matchesServer(data.verification, v),
      rpc: v.rpc,
      chainRead: reachOf(v) === 2,
      chainUnread: v.chainUnread,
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
      chainRead: false,
      chainUnread: null,
      notes: [VERIFY_FAILED],
      checks: {},
      markets: [],
      verifier: proof.VERIFIER_VERSION,
    };
  } finally {
    capped?.stop();
  }
}

/** Where the checks ran. Never "against the chain" unless the feed was read. */
function whereText(lv: LocalVerification): string {
  if (lv.chainRead) return ST.againstChain;
  if (lv.chainUnread === "behind") return `${ST.onRecord} (${ST.chainBehind})`;
  return lv.chainUnread !== null || lv.rpc !== "none"
    ? `${ST.onRecord} (${ST.chainUnread})`
    : ST.onRecord;
}

/** The summary's word on the recompute. A void that rests on a flag nobody read is said to be the record's word, and
 *  nothing is said to recompute before a market is final. */
function recomputeText(d: Settlement, lv: LocalVerification & { level: number }): string {
  if (lv.recomputeOk === null) return ST.notRecomputed;
  if (!lv.recomputeOk) return ST.noRecompute;
  const record = settlement.recordView(d as unknown as proof.Bundle);
  const flag = settlement.unreadFlag({
    flagsRead: settlement.flagsRead(lv.checks),
    dayVoid: record.dayVoid,
  });
  if (flag) return `${ST.recordSays} ${flag} ${ST.flagUnread}`;
  return record.anyFinal ? ST.recomputes : ST.noneFinal;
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
    if (isIncomplete(d))
      return {
        summary: `${d.ticker} settlement for ${d.date}: ${ST.incomplete} (${d.reason}), ${ST.nothingToCheck}.`,
        data: d,
        meta: r.meta,
      };
    const c = d.close;
    const roundPart = c.round ? `, Chainlink round ${c.round.roundId}` : `, ${ST.noRound}`;
    const voidPart = c.dayVoid !== "NONE" ? `, day void ${c.dayVoid}` : "";
    const head = `${d.ticker} settlement for ${d.date}: ${c.final ? "final" : "not final"}${roundPart}${voidPart}`;
    if (!(i.verify ?? true)) return { summary: `${head}.`, data: d, meta: r.meta };
    const lv = await localVerification(d, chain?.proofReader());
    const failed = Object.values(lv.checks).filter((x) => !x).length;
    const tail =
      lv.level === null
        ? VERIFY_FAILED
        : `checked here at level ${lv.level} ${whereText(lv)}: ${lv.ok ? ST.checksPassed : failed > 0 ? plural(failed, ST.checkFailed, ST.checksFailed) : ST.checksFailed}; ${recomputeText(d, { ...lv, level: lv.level })}; ${serverText(d.verification, { ...lv, level: lv.level })}`;
    return {
      summary: `${head}; ${tail}.`,
      data: d,
      meta: r.meta,
      extra: { localVerification: lv },
    };
  },
});
