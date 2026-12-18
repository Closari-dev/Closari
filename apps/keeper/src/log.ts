export type Level = "debug" | "info" | "warn" | "error";
export type Logger = (level: Level, msg: string, fields?: Record<string, unknown>) => void;

const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

/** One JSON object per line; bigints become decimal strings. */
export function stringifyLine(obj: Record<string, unknown>): string {
  return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

export function jsonLogger(
  write: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
  minLevel: Level = "info",
): Logger {
  return (level, msg, fields = {}) => {
    if (RANK[level] < RANK[minLevel]) return;
    write(stringifyLine({ ts: new Date().toISOString(), level, msg, ...fields }));
  };
}
