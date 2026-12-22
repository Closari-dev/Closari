// The alert table in infra/README.md, generated from ALERT_CODES in @closari/service. Without an argument it fails when
// the README is out of date (`bun run checks`); with --write it brings the README up to date.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALERT_CODES, type AlertCode } from "../../packages/service/src/alert-codes.ts";

const START =
  "<!-- alert-table: generated from ALERT_CODES by `bun run scripts/docs/alert-table.ts --write` -->";
const END = "<!-- alert-table: end -->";
const ORDER = ["critical", "warn", "info"] as const;

/** One row per code, the critical ones on top and otherwise in the catalogue's order. */
export function alertTable(): string {
  const rows = (Object.keys(ALERT_CODES) as AlertCode[]).map((code) => {
    const a = ALERT_CODES[code];
    const cells = [`\`${code}\``, a.severity, a.raisedBy.join(", "), a.meaning, a.action];
    return { rank: ORDER.indexOf(a.severity), line: `| ${cells.map(cell).join(" | ")} |` };
  });
  return [
    "| Code | Severity | Raised by | Meaning | What to do |",
    "| --- | --- | --- | --- | --- |",
    ...rows.sort((a, b) => a.rank - b.rank).map((r) => r.line),
  ].join("\n");
}

const cell = (text: string) => text.replaceAll("|", "\\|");

/** `readme` with the current table between its two markers. */
export function withAlertTable(readme: string): string {
  const [from, to] = [readme.indexOf(START), readme.indexOf(END)];
  if (from < 0 || to < from) throw new Error("the alert-table markers are missing");
  return `${readme.slice(0, from)}${START}\n\n${alertTable()}\n\n${readme.slice(to)}`;
}

if (import.meta.main) {
  const file = join(import.meta.dir, "..", "..", "infra", "README.md");
  const now = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  const want = withAlertTable(now);
  if (process.argv.includes("--write")) {
    writeFileSync(file, want);
    console.log("infra/README.md has the current alert table");
  } else if (now !== want) {
    console.error(
      "the alert table in infra/README.md is out of date: run `bun run scripts/docs/alert-table.ts --write`",
    );
    process.exit(1);
  } else console.log("the alert table in infra/README.md is current");
}
