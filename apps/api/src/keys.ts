import { timingSafeEqual } from "node:crypto";
import { fromTs, type Sql } from "@closari/db";
import {
  type Address,
  BaseError,
  getAddress,
  type Hex,
  HttpRequestError,
  type PublicClient,
  SocketClosedError,
  sha256,
  TimeoutError,
  toBytes,
  WebSocketRequestError,
} from "viem";
import { type ApiChain, tierOf } from "./chain.ts";
import { ApiError, untilUtcMidnight } from "./errors.ts";

export const KEY_PATTERN = /^cls_[A-Za-z0-9_-]{43}$/;
export const KEYS_PER_IP_DAY = 5;
export const LINKS_PER_ACCOUNT = 3;
export const LINK_DAYS = 30;
export const ISSUED_SKEW_S = 600;
export const TIER_CACHE_MS = 600_000;
export const UNUSED_DAYS = 90;
/** Bounds on the in-process maps (D5: one instance). */
const MAX_ENTRIES = 50_000;

/** D44: cls_ + 32 random bytes in base64url (43 characters). */
export function newKey(): string {
  return `cls_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}
export const hashKey = (key: string): Hex => sha256(toBytes(key));

export const LINK_TYPES = {
  ClosariApiKey: [
    { name: "keyHash", type: "bytes32" },
    { name: "account", type: "address" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;
export const linkTypedData = (
  chainId: number,
  keyHash: Hex,
  account: Address,
  issuedAt: bigint,
) => ({
  domain: { name: "Closari API", version: "1", chainId },
  types: LINK_TYPES,
  primaryType: "ClosariApiKey" as const,
  message: { keyHash, account, issuedAt },
});

const b = (h: string) => Buffer.from(h.slice(2), "hex");
const utcDay = (s: number) => new Date(s * 1_000).toISOString().slice(0, 10);
/** A transport failure (the chain could not be asked), as opposed to a signature that does not verify. */
const isTransport = (e: unknown) =>
  e instanceof BaseError &&
  !!e.walk(
    (x) =>
      x instanceof HttpRequestError ||
      x instanceof TimeoutError ||
      x instanceof WebSocketRequestError ||
      x instanceof SocketClosedError,
  );

export type ResolvedKey = { hash: Hex; tier: number; account: Address | null };

/**
 * Anonymous API keys and stake links. Keys, their hashes and link signatures are never logged and never placed in
 * an error's details.
 */
export class KeyService {
  private readonly created = new Map<string, number>();
  private readonly used = new Map<Hex, string>();
  private readonly tiers = new Map<Address, { tier: number; at: number }>();

  constructor(
    private readonly o: {
      sql: Sql;
      chain: ApiChain;
      client?: PublicClient;
      chainId: number;
      now: () => number;
    },
  ) {}

  /** At most 5 keys per IP per UTC day; the key is returned once and only its SHA-256 is stored. */
  async create(ip: string): Promise<{ key: string; prefix: string }> {
    const now = this.o.now();
    const today = utcDay(now);
    const k = `${ip}|${today}`;
    const n = this.created.get(k) ?? 0;
    if (n >= KEYS_PER_IP_DAY)
      throw new ApiError("RATE_LIMITED", { limit: "keys per IP per day" }, untilUtcMidnight(now));
    if (this.created.size >= MAX_ENTRIES)
      for (const key of this.created.keys())
        if (!key.endsWith(`|${today}`)) this.created.delete(key);
    this.created.set(k, n + 1);
    const key = newKey();
    const prefix = key.slice(0, 8);
    await this.o
      .sql`insert into api_keys (key_hash, key_prefix) values (${b(hashKey(key))}, ${prefix})`;
    return { key, prefix };
  }

  /** null for no key; API_KEY_INVALID for a malformed or unknown key. */
  async resolve(apiKey: string | null): Promise<ResolvedKey | null> {
    if (apiKey === null) return null;
    if (!KEY_PATTERN.test(apiKey)) throw new ApiError("API_KEY_INVALID");
    const hash = hashKey(apiKey);
    const want = b(hash);
    const [row] = await this.o.sql<
      { key_hash: Buffer; account: Buffer | null; expires_at: string | null }[]
    >`select k.key_hash, l.account, l.expires_at from api_keys k
      left join api_key_links l on l.key_hash = k.key_hash where k.key_hash = ${want}`;
    // The lookup is by SHA-256 (a timing difference there says nothing about the key); the stored hash is compared
    // in constant time as well.
    if (!row || row.key_hash.length !== want.length || !timingSafeEqual(row.key_hash, want))
      throw new ApiError("API_KEY_INVALID");
    const now = this.o.now();
    const today = utcDay(now);
    if (this.used.get(hash) !== today) {
      if (this.used.size >= MAX_ENTRIES) this.used.clear();
      this.used.set(hash, today);
      await this.o.sql`update api_keys set last_used_day = ${today}::date where key_hash = ${want}`;
    }
    const live = row.account && row.expires_at && fromTs(row.expires_at).getTime() / 1_000 > now;
    const linked = live ? getAddress(`0x${(row.account as Buffer).toString("hex")}`) : null;
    return { hash, account: linked, tier: linked ? await this.tierOf(linked) : 0 };
  }

  /** The rate tier is the discount tier: matureOf against tiers(), cached 10 minutes (spec §8.6). */
  async tierOf(account: Address): Promise<number> {
    const hit = this.tiers.get(account);
    if (hit && Date.now() - hit.at < TIER_CACHE_MS) return hit.tier;
    const [a, t] = await Promise.all([this.o.chain.account(account), this.o.chain.tiers()]);
    const tier = tierOf(a.matureOf, t);
    if (this.tiers.size >= MAX_ENTRIES) this.tiers.clear();
    this.tiers.set(account, { tier, at: Date.now() });
    return tier;
  }

  /** D45: EIP-712 ClosariApiKey(keyHash, account, issuedAt), EOA or ERC-1271; a link lasts 30 days; an account keeps
   *  its 3 newest links; a key links one account. */
  async link(
    apiKey: string | null,
    i: { account: Address; issuedAt: number; signature: Hex },
  ): Promise<{ account: Address; tier: number; expiresAt: number }> {
    const who = await this.resolve(apiKey);
    if (!who) throw new ApiError("API_KEY_INVALID");
    if (Math.abs(i.issuedAt - this.o.now()) > ISSUED_SKEW_S)
      throw new ApiError("STAKE_LINK_INVALID", { field: "issuedAt" });
    const client = this.o.client;
    if (!client) throw new ApiError("UPSTREAM_RPC");
    const account = getAddress(i.account);
    let valid: boolean;
    try {
      valid = await client.verifyTypedData({
        address: account,
        ...linkTypedData(this.o.chainId, who.hash, account, BigInt(i.issuedAt)),
        signature: i.signature,
      });
    } catch (e) {
      if (isTransport(e)) throw new ApiError("UPSTREAM_RPC");
      valid = false;
    }
    if (!valid) throw new ApiError("STAKE_LINK_INVALID", { field: "signature" });
    const expiresAt = i.issuedAt + LINK_DAYS * 86_400;
    await this.o.sql.begin(async (tx) => {
      await tx`insert into api_key_links (key_hash, account, signature, issued_at, expires_at)
        values (${b(who.hash)}, ${b(account)}, ${b(i.signature)},
          to_timestamp(${String(i.issuedAt)}::double precision),
          to_timestamp(${String(expiresAt)}::double precision))
        on conflict (key_hash) do update set account = excluded.account, signature = excluded.signature,
          issued_at = excluded.issued_at, expires_at = excluded.expires_at, created_at = now()`;
      await tx`delete from api_key_links where key_hash in (
        select key_hash from api_key_links where account = ${b(account)}
        order by created_at desc, issued_at desc offset ${LINKS_PER_ACCOUNT})`;
    });
    this.tiers.delete(account);
    return { account, tier: await this.tierOf(account), expiresAt };
  }

  /** Keys unused for 90 days are deleted, their links with them. */
  async purge(): Promise<number> {
    const [r] = await this.o.sql<{ n: number }[]>`
      with gone as (
        delete from api_keys
        where coalesce(last_used_day, created_at::date) < current_date - ${UNUSED_DAYS}::int
        returning key_hash),
      links as (delete from api_key_links where key_hash in (select key_hash from gone))
      select count(*)::int as n from gone`;
    return r?.n ?? 0;
  }
}
