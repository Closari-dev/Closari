import { safeErrorText } from "@closari/service";

/** What a command may print about a failed database call: Postgres's own message or else the error's name, and its
 *  code (ECONNREFUSED, or an SQLSTATE such as 28P01). Never the error itself: for a URL that does not parse it holds
 *  the whole URL, password included. */
export function dbErrorText(e: unknown): string {
  const text = safeErrorText(
    e instanceof Error && e.name === "PostgresError" ? { shortMessage: e.message } : e,
  );
  const code = (e as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? `${text} (${code})` : text;
}
