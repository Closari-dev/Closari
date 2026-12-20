import { type Address, getAddress, isAddress } from "viem";

export type EnvReader = {
  problems: string[];
  str(k: string): string | undefined;
  req(k: string): string;
  int(k: string, def: number, min?: number): number;
  big(k: string, def?: bigint): bigint | undefined;
  bool(k: string, def: boolean): boolean;
  addr(k: string, v: string): Address;
};

/** Collects every problem instead of failing at the first one. Values never appear in messages: some are secrets. */
export function envReader(env: Record<string, string | undefined>): EnvReader {
  const problems: string[] = [];
  const str = (k: string) => {
    const v = env[k]?.trim();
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
  return { problems, str, req, int, big, bool, addr };
}

export class ServiceConfigError extends Error {
  constructor(service: string, problems: string[]) {
    super(`${service} configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}
