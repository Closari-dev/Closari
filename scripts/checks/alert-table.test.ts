import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALERT_CODES } from "../../packages/service/src/alert-codes.ts";
import { alertTable, withAlertTable } from "../docs/alert-table.ts";
import { apiCopyHits } from "./check-api-copy.ts";

const README = join(import.meta.dir, "..", "..", "infra", "README.md");
const readme = () => readFileSync(README, "utf8").replaceAll("\r\n", "\n");

describe("the alert table of infra/README.md", () => {
  test("has one row of five cells per code, the critical ones on top", () => {
    const rows = alertTable().split("\n").slice(2);
    expect(rows.map((r) => /^\| `(\w+)` \|/.exec(r)?.[1] ?? r).sort()).toEqual(
      Object.keys(ALERT_CODES).sort(),
    );
    for (const r of rows) expect(r.split(/(?<!\\)\|/)).toHaveLength(7);
    const severities = rows.map((r) => r.split(" | ")[1]);
    expect(severities.lastIndexOf("critical")).toBeLessThan(severities.indexOf("warn"));
    expect(severities.lastIndexOf("warn")).toBeLessThan(severities.indexOf("info"));
  });

  test("is current, and a changed row is noticed and repaired", () => {
    const now = readme();
    expect(withAlertTable(now)).toBe(now);
    const stale = now.replace("| `i1` | critical |", "| `i1` | warn |");
    expect(stale).not.toBe(now);
    expect(withAlertTable(stale)).toBe(now);
  });

  test("a README without the markers is refused, never overwritten", () => {
    expect(() => withAlertTable("# Closari\n")).toThrow("markers");
  });

  test("its text passes the copy rules (Overview §14)", () => {
    for (const [code, a] of Object.entries(ALERT_CODES))
      expect([code, apiCopyHits(`${a.meaning} ${a.action}`)]).toEqual([code, []]);
  });
});
