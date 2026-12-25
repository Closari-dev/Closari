import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { ALERT_CODES, type AlertCode, type AlertRaiser } from "../src/alert-codes.ts";

/** Codes in the table whose raise site is still to be written. A code leaves this list with the change that raises it:
 *  the test below fails while a listed code has a site. */
const SITE_TO_COME: readonly AlertCode[] = [];

const ROOT = join(import.meta.dir, "..", "..", "..");
const codes = Object.keys(ALERT_CODES) as AlertCode[];
type Site = { code: string; by: AlertRaiser; file: string };

/** Every raise site in the services' sources. A code is written as a literal where it is raised: in a `.raise("code"`
 *  call, or as the `code` of one of the indexer's findings, which the page or the monitor raises. */
function raiseSites(): { sites: Site[]; notLiteral: string[] } {
  const sites: Site[] = [];
  const notLiteral: string[] = [];
  for (const app of ["keeper", "indexer", "api", "testnet"] as const)
    for (const f of new Glob(`apps/${app}/src/**/*.ts`).scanSync(ROOT)) {
      const file = f.replaceAll("\\", "/");
      const text = readFileSync(join(ROOT, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1");
      for (const m of text.matchAll(/\.raise\(\s*(?:"(\w+)"|([^\s,)]+))/g)) {
        if (m[1] !== undefined) sites.push({ code: m[1], by: app, file });
        // MonitorRun.raise takes a finding, whose code is found below.
        else if (m[2] !== "f" && m[2] !== "{") notLiteral.push(`${file}: ${m[0]}`);
      }
      if (app !== "indexer") continue;
      const by = file.includes("/monitor/") ? "monitor" : "indexer";
      for (const m of text.matchAll(/\bcode:\s*"(\w+)"/g))
        sites.push({ code: m[1] as string, by, file });
    }
  return { sites, notLiteral };
}

describe("ALERT_CODES", () => {
  const { sites, notLiteral } = raiseSites();
  const raisers = (code: string) =>
    [...new Set(sites.filter((s) => s.code === code).map((s) => s.by))].sort();

  test("every code has a raise site in each service named in raisedBy, and in no other", () => {
    expect(notLiteral).toEqual([]);
    const wrong = codes
      .filter((c) => !SITE_TO_COME.includes(c))
      .map((c) => ({ code: c, table: [...ALERT_CODES[c].raisedBy].sort(), sites: raisers(c) }))
      .filter((x) => JSON.stringify(x.table) !== JSON.stringify(x.sites));
    expect(wrong).toEqual([]);
    expect(sites.filter((s) => !codes.includes(s.code as AlertCode))).toEqual([]);
  });

  test("the codes on that list have no site yet: take a code off the list when it gets one", () => {
    expect(SITE_TO_COME.filter((c) => raisers(c).length > 0)).toEqual([]);
  });

  test("severities: what must reach someone at once is critical", () => {
    const of = (s: string) => codes.filter((c) => ALERT_CODES[c].severity === s).sort();
    expect(of("critical")).toEqual(
      [
        // Solvency, late trades, a settlement that differs, the safety stops.
        "i1",
        "i2",
        "lateTrade",
        "poolSolvency",
        "recomputeMismatch",
        "dayVoidStop",
        "voidLossStop",
        // A day that does not settle, or may not.
        "noDayFinal",
        "lateSettlement",
        "guardianVoid",
        "depositsClosed",
        "oraclePausedTrading",
        "stepListEnded",
        "stockMismatch",
        "stockTwice",
        "stockTouched",
        "chainVeryLate",
        "feedUnreadable",
        "feedAccessController",
        "feedPhaseChange",
        "calendar",
        "txPending",
        "txFeeCap",
        "noTokens",
        "balance",
        "headStale",
        "keeperStalled",
        "dayNotListed",
        "marketNotSwept",
        "nextDayUnlisted",
        "poolTooSmall",
        // Settings that change soon, or without a wait.
        "timelockProposed",
        "timelockWatchReset",
        "timelockNoDelay",
        // Ingestion that stands still or misses data, and a silent monitor.
        "noAssets",
        "startBlockAfterAssets",
        "logsUnpageable",
        "logDecodeFailed",
        "reorgBeyondWindow",
        "monitorStale",
        "multiplierChanged",
      ].sort() as AlertCode[],
    );
    expect(of("info")).toEqual([
      "leftOutOpen",
      "multiplierStep",
      "poolUnbooked",
      "proofLevelSameBlock",
    ]);
  });

  test("meaning and action are filled in, and an action is one sentence", () => {
    for (const c of codes) {
      const { meaning, action } = ALERT_CODES[c];
      expect([c, /\w.*\.$/.test(meaning), /\w.*\.$/.test(action)]).toEqual([c, true, true]);
      expect([c, /[.!?]\s/.test(action)]).toEqual([c, false]);
    }
  });
});
