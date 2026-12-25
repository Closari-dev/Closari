import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chain } from "@closari/core";
import { type Db, schema } from "@closari/db";
import { type Address, getAddress } from "viem";

export type TickerSource = "config" | "symbol" | "local" | "address";
/** `stockToken`: the token behind the view; null: the address is the token itself. */
type Entry = { ticker: string; source: TickerSource; stockToken: Address | null };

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

/** The entries of the file, as resolveStocks takes them. */
export const viewsIn = (
  config: ReadonlyMap<string, string>,
): { address: Address; ticker: string }[] =>
  [...config].map(([address, ticker]) => ({ address: getAddress(address), ticker }));

/** The tickers of a chain's stock tokens: on the live chain the launch's from core, and what the file adds or says otherwise.
 *  The tokens' own symbols are no tickers there (NVDAc). */
export function assetsOf(chainId: number, path?: string): Map<string, string> {
  const launch = chainId === chain.BASE.id ? chain.LAUNCH_STOCKS : [];
  return new Map([
    ...launch.map((s) => [s.token.toLowerCase(), s.ticker] as const),
    ...loadAssetsConfig(path ?? assetsConfigPath(chainId)),
  ]);
}

const clean = (s: string | null): string | null => {
  const t = s?.trim().toUpperCase() ?? "";
  return /^[A-Z0-9.]{1,12}$/.test(t) ? t : null;
};

/** DeployLocal names each mock feed "RH<T> / USD" (Chainlink settlement spec §11.3): the ticker of a local token. */
export function tickerOfDescription(d: string | null): string | null {
  const m = /^RH([A-Z0-9.]{1,12}) \/ USD$/.exec(d?.trim() ?? "");
  return m?.[1] ?? null;
}

/** D22 with spec §11.3: config, then symbol(), then (31337) the feed's description, then the address. */
export class TickerBook {
  private readonly byToken = new Map<Address, Entry>();
  private readonly owner = new Map<string, Address>();

  constructor(
    private readonly o: {
      chainId: number;
      config: Map<string, string>;
      symbol: (token: Address) => Promise<string | null>;
      description: (feed: Address) => Promise<string | null>;
      stockToken: (address: Address) => Promise<Address | null>;
    },
  ) {}

  static async load(db: Db, o: ConstructorParameters<typeof TickerBook>[0]): Promise<TickerBook> {
    const b = new TickerBook(o);
    for (const r of await db.select().from(schema.assets))
      b.set(r.token, {
        ticker: r.ticker,
        source: r.tickerSource as TickerSource,
        stockToken: r.stockToken,
      });
    return b;
  }

  /** Forgets everything and reloads from the database (after a failed page, or a rewind). */
  async reload(db: Db): Promise<void> {
    this.byToken.clear();
    this.owner.clear();
    for (const r of await db.select().from(schema.assets))
      this.set(r.token, {
        ticker: r.ticker,
        source: r.tickerSource as TickerSource,
        stockToken: r.stockToken,
      });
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

  async resolve(token: Address, clFeed: Address): Promise<Entry> {
    const t = getAddress(token);
    const hit = this.byToken.get(t);
    if (hit) return hit;
    const stockToken = await this.o.stockToken(t);
    const free = (ticker: string | null, source: TickerSource): Entry | null => {
      if (!ticker) return null;
      const o = this.owner.get(ticker);
      return o === undefined || o === t ? { ticker, source, stockToken } : null;
    };
    const named = (a: Address | null) => (a ? this.o.config.get(a.toLowerCase()) : undefined);
    const local = async () =>
      this.o.chainId === 31337 ? tickerOfDescription(await this.o.description(clFeed)) : null;
    const e = free(named(stockToken) ?? named(t) ?? null, "config") ??
      free(clean(await this.o.symbol(stockToken ?? t)), "symbol") ??
      free(await local(), "local") ?? {
        ticker: `T${t.slice(2, 10).toUpperCase()}`,
        source: "address" as const,
        stockToken,
      };
    this.set(t, e);
    return e;
  }
}
