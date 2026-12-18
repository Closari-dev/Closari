import type { Hex, PriceUpdate, UpdateFetcher } from "./types.ts";

export class HermesError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HermesError";
  }
}

/** HTTP 401 or 403: the API key is missing, wrong or out of terms (Backend §4.1 alert). */
export class HermesAuthError extends HermesError {
  constructor(status: number) {
    super(status, `Hermes refused the request (HTTP ${status}): check HERMES_API_KEY`);
    this.name = "HermesAuthError";
  }
}

export type HermesOptions = {
  url: string;
  apiKey?: string;
  /** Header that carries the key. "Authorization" (default) sends "Bearer <key>"; any other sends the raw key. */
  apiKeyHeader?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

type ParsedPrice = { price: string; conf: string; expo: number; publish_time: number };
type HermesResponse = {
  binary: { encoding: string; data: string[] };
  parsed?: { id: string; price: ParsedPrice; metadata?: { prev_publish_time?: number } }[];
};

const bare = (id: string) => id.toLowerCase().replace(/^0x/, "");

export class HermesClient implements UpdateFetcher {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: HermesOptions) {
    this.fetchFn = opts.fetch ?? fetch;
  }

  fetchUpdateAt(feedId: Hex, ts: number): Promise<PriceUpdate | null> {
    return this.get(`v2/updates/price/${ts}`, feedId);
  }

  latestUpdate(feedId: Hex): Promise<PriceUpdate | null> {
    return this.get("v2/updates/price/latest", feedId);
  }

  private async get(path: string, feedId: Hex): Promise<PriceUpdate | null> {
    const base = this.opts.url.endsWith("/") ? this.opts.url : `${this.opts.url}/`;
    const url = new URL(path, base);
    url.searchParams.append("ids[]", feedId);
    url.searchParams.set("encoding", "hex");
    url.searchParams.set("parsed", "true");
    const headers: Record<string, string> = {};
    if (this.opts.apiKey) {
      const h = this.opts.apiKeyHeader ?? "Authorization";
      headers[h] =
        h.toLowerCase() === "authorization" ? `Bearer ${this.opts.apiKey}` : this.opts.apiKey;
    }
    const res = await this.fetchFn(url, {
      headers,
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
    });
    if (res.status === 401 || res.status === 403) throw new HermesAuthError(res.status);
    if (res.status === 404) return null;
    if (!res.ok) throw new HermesError(res.status, `Hermes HTTP ${res.status} for ${url.pathname}`);
    const body = (await res.json()) as HermesResponse;
    const p = body.parsed?.find((x) => bare(x.id) === bare(feedId));
    if (!p) return null;
    return {
      updateData: body.binary.data.map((d) => (d.startsWith("0x") ? d : `0x${d}`) as Hex),
      price: BigInt(p.price.price),
      conf: BigInt(p.price.conf),
      expo: p.price.expo,
      publishTime: p.price.publish_time,
      prevPublishTime: p.metadata?.prev_publish_time ?? -1,
    };
  }
}
