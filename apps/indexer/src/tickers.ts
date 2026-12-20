import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Db, schema } from "@closari/db";
import { type Address, getAddress, type Hex, keccak256, toBytes } from "viem";

export type TickerSource = "config" | "symbol" | "local" | "address";
type Entry = { ticker: string; source: TickerSource };

const ROOT = join(import.meta.dir, "..", "..", "..");
export const assetsConfigPath = (chainId: number) =>
  join(ROOT, "contracts", "config", `assets.${chainId}.json`);

/** contracts/config/assets.<chainId>.json: lower-case token → ticker. Missing file: empty. */
export function loadAssetsConfig(path: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(path)) return out;
  const j = JSON.parse(readFileSync(path, "utf8")) as {
    assets?: Record<string, { token?: string }>;
  };
  for (const [t, a] of Object.entries(j.assets ?? {}))
    if (a.token) out.set(a.token.toLowerCase(), t);
  return out;
}

/** The ticker list DeployLocal draws local tickers from. */
export function localTickers(): string[] {
  const p = assetsConfigPath(4663);
  return existsSync(p)
    ? ((JSON.parse(readFileSync(p, "utf8")) as { tickers?: string[] }).tickers ?? [])
    : [];
}

const clean = (s: string | null): string | null => {
  const t = s?.trim().toUpperCase() ?? "";
  return /^[A-Z0-9.]{1,12}$/.test(t) ? t : null;
};

/** D22 with spec adjustment 2: config, then symbol(), then (31337) DeployLocal's pythId rule, then the address. */
export class TickerBook {
  private readonly byToken = new Map<Address, Entry>();
  private readonly owner = new Map<string, Address>();

  constructor(
    private readonly o: {
      chainId: number;
      config: Map<string, string>;
      local: readonly string[];
      symbol: (token: Address) => Promise<string | null>;
    },
  ) {}

  static async load(db: Db, o: ConstructorParameters<typeof TickerBook>[0]): Promise<TickerBook> {
    const b = new TickerBook(o);
    for (const r of await db.select().from(schema.assets))
      b.set(r.token, { ticker: r.ticker, source: r.tickerSource as TickerSource });
    return b;
  }

  /** Forgets everything and reloads from the database (after a failed page, or a rewind). */
  async reload(db: Db): Promise<void> {
    this.byToken.clear();
    this.owner.clear();
    for (const r of await db.select().from(schema.assets))
      this.set(r.token, { ticker: r.ticker, source: r.tickerSource as TickerSource });
  }

  has(token: Address): boolean {
    return this.byToken.has(getAddress(token));
  }

  get(token: Address): string | undefined {
    return this.byToken.get(getAddress(token))?.ticker;
  }

  set(token: Address, e: Entry): void {
    this.byToken.set(getAddress(token), e);
    this.owner.set(e.ticker, getAddress(token));
  }

  async resolve(token: Address, pythId: Hex): Promise<Entry> {
    const t = getAddress(token);
    const hit = this.byToken.get(t);
    if (hit) return hit;
    const free = (ticker: string | null, source: TickerSource): Entry | null => {
      if (!ticker) return null;
      const o = this.owner.get(ticker);
      return o === undefined || o === t ? { ticker, source } : null;
    };
    const local = () =>
      this.o.chainId === 31337
        ? (this.o.local.find((x) => keccak256(toBytes(`local:${x}`)) === pythId.toLowerCase()) ??
          null)
        : null;
    const e = free(this.o.config.get(t.toLowerCase()) ?? null, "config") ??
      free(clean(await this.o.symbol(t)), "symbol") ??
      free(local(), "local") ?? {
        ticker: `T${t.slice(2, 10).toUpperCase()}`,
        source: "address" as const,
      };
    this.set(t, e);
    return e;
  }
}
