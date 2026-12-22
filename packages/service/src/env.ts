import { hideUrl } from "@closari/core";
import { type Address, getAddress, isAddress } from "viem";

export type EnvReader = {
  problems: string[];
  str(k: string): string | undefined;
  req(k: string): string;
  int(k: string, def: number, min?: number): number;
  big(k: string, def?: bigint): bigint | undefined;
  bool(k: string, def: boolean): boolean;
  addr(k: string, v: string): Address;
  /** A required Postgres URL. */
  postgres(k: string): string;
};

export const POSTGRES_URL_RULE =
  "must be a postgres://user:password@host:port/database URL, with /, ?, # and @ in the password percent-encoded";

/**
 * A whole Postgres URL: user, host and database are there, and nothing of a password stands outside its place. To be
 * asked before postgres.js sees the URL. Version 4 refuses none: a "/" left as it is in a password makes the user and
 * the start of the password the host it looks up, and a missing host is localhost.
 */
export function isPostgresUrl(v: string): boolean {
  if (!/^postgres(ql)?:\/\//.test(v) || !URL.canParse(v)) return false;
  // With a user in it, a URL without a host does not parse.
  const { username, pathname, search, hash } = new URL(v);
  // A password cut short leaves its rest, and the real "@host", behind the slash.
  return username !== "" && /^\/[^/@]+$/.test(pathname) && !(search + hash).includes("@");
}

/** Collects every problem instead of failing at the first one. Values never appear in messages: some are secrets. */
export function envReader(env: Record<string, string | undefined>): EnvReader {
  const problems: string[] = [];
  const str = (k: string) => {
    const v = env[k]?.trim();
    // Whatever a node or a webhook answers later: no error text may show a part of it.
    if (v && (v.includes("://") || /(^|_)URL(_|$)/.test(k))) hideUrl(v);
    return v ? v : undefined;
  };
  const req = (k: string) => {
    const v = str(k);
    if (!v) problems.push(`${k} is required`);
    return v ?? "";
  };
  const int = (k: string, def: number, min = 0) => {
    const v = str(k);
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) {
      problems.push(`${k} must be an integer ≥ ${min}`);
      return def;
    }
    return n;
  };
  const big = (k: string, def?: bigint) => {
    const v = str(k);
    if (v === undefined) return def;
    if (!/^\d+$/.test(v)) {
      problems.push(`${k} must be a whole number`);
      return def;
    }
    return BigInt(v);
  };
  const bool = (k: string, def: boolean) => {
    const v = str(k)?.toLowerCase();
    if (v === undefined) return def;
    if (v !== "true" && v !== "false") problems.push(`${k} must be true or false`);
    return v === "true";
  };
  const addr = (k: string, v: string) => {
    if (!isAddress(v, { strict: false })) {
      problems.push(`${k} must be an address`);
      return "0x0000000000000000000000000000000000000000" as Address;
    }
    return getAddress(v);
  };
  const postgres = (k: string) => {
    const v = req(k);
    if (v && !isPostgresUrl(v)) problems.push(`${k} ${POSTGRES_URL_RULE}`);
    return v;
  };
  return { problems, str, req, int, big, bool, addr, postgres };
}

export class ServiceConfigError extends Error {
  constructor(service: string, problems: string[]) {
    super(`${service} configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}
