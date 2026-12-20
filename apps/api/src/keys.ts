import { timingSafeEqual } from "node:crypto";
import { fromTs, type Sql } from "@closari/db";
import { type Logger, safeErrorText } from "@closari/service";
import {
  type Address,
  BaseError,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  type Hex,
  HttpRequestError,
  hashTypedData,
  isErc6492Signature,
  isErc8010Signature,
  type PublicClient,
  parseAbi,
  recoverTypedDataAddress,
  SocketClosedError,
  sha256,
  TimeoutError,
  toBytes,
  WebSocketRequestError,
} from "viem";
import { type ApiChain, tierOf } from "./chain.ts";
import { rateIdOf } from "./client.ts";
import { ApiError, untilUtcMidnight } from "./errors.ts";
import { Lru } from "./lru.ts";

export const KEY_PATTERN = /^cls_[A-Za-z0-9_-]{43}$/;
export const KEYS_PER_IP_DAY = 5;
export const LINKS_PER_ACCOUNT = 3;
export const LINK_DAYS = 30;
export const ISSUED_SKEW_S = 600;
export const TIER_CACHE_MS = 600_000;
/** After a failed tier read the last known tier (or 0) is kept this long before the chain is asked again. */
export const TIER_FALLBACK_MS = 30_000;
export const UNUSED_DAYS = 90;
/** A known key's row (account, link expiry) is reused this long before the database is read again. */
export const KEY_CACHE_MS = 30_000;
/** An unknown key hash is refused from memory this long. */
export const UNKNOWN_KEY_CACHE_MS = 60_000;
/** Gas for the ERC-1271 isValidSignature call of a stake link. */
export const ERC1271_GAS = 300_000n;
export const ERC1271_MAGIC = "0x1626ba7e";
/** Bounds on the in-process maps (D5: one instance). */
export const MAX_ENTRIES = 50_000;
const MAX_UNKNOWN = 10_000;

const erc1271Abi = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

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
const safely = (f: () => boolean) => {
  try {
    return f();
  } catch {
    return false;
  }
};
/** ERC-6492 (counterfactual) and ERC-8010 (7702 authorisation) wrappers would make the verifier run code the caller
 *  chooses. They are refused: an undeployed account cannot hold a mature stake anyway. */
export const isWrappedSignature = (sig: Hex): boolean =>
  safely(() => isErc6492Signature(sig)) || safely(() => isErc8010Signature(sig));

/** A key's database row: its hash, and the linked account with the link's expiry (unix seconds), if any. */
export type KeyRow = { hash: Hex; account: Address | null; expiresAt: number | null };
export type ResolvedKey = { hash: Hex; tier: number; account: Address | null };

/**
 * Anonymous API keys and stake links. Keys, their hashes and link signatures are never logged and never placed in
 * an error's details.
 */
export class KeyService {
  private readonly created: Lru<string, number>;
  private readonly used: Lru<Hex, string>;
  private readonly tiers: Lru<Address, { tier: number; until: number }>;
  private readonly known: Lru<Hex, { row: KeyRow; at: number }>;
  private readonly unknown = new Lru<Hex, number>(MAX_UNKNOWN);
  private tierWarnAt = Number.NEGATIVE_INFINITY;
  /** One in-flight read per key hash and per account: concurrent callers share it (single flight). */
  private readonly keyFlights = new Map<Hex, Promise<KeyRow>>();
  private readonly tierFlights = new Map<Address, Promise<number>>();
  /** Database lookups of a key (for tests and metrics). */
  lookups = 0;

  constructor(
    private readonly o: {
      sql: Sql;
      chain: ApiChain;
      client?: PublicClient;
      chainId: number;
      /** Unix seconds. */
      now: () => number;
      /** Milliseconds, for the caches. */
      nowMs?: () => number;
      log?: Logger;
      maxEntries?: number;
    },
  ) {
    const max = o.maxEntries ?? MAX_ENTRIES;
    this.created = new Lru(max);
    this.used = new Lru(max);
    this.tiers = new Lru(max);
    this.known = new Lru(max);
  }

  private ms(): number {
    return this.o.nowMs ? this.o.nowMs() : Date.now();
  }

  get createdSize(): number {
    return this.created.size;
  }

  /** At most 5 keys per IP (IPv6: per /64) per UTC day; the key is returned once and only its SHA-256 is stored. */
  async create(ip: string): Promise<{ key: string; prefix: string }> {
    const now = this.o.now();
    const k = `${rateIdOf(ip)}|${utcDay(now)}`;
    const n = this.created.get(k) ?? 0;
    if (n >= KEYS_PER_IP_DAY)
      throw new ApiError("RATE_LIMITED", { limit: "keys per IP per day" }, untilUtcMidnight(now));
    this.created.set(k, n + 1);
    const key = newKey();
    const prefix = key.slice(0, 8);
    await this.o
      .sql`insert into api_keys (key_hash, key_prefix) values (${b(hashKey(key))}, ${prefix})`;
    return { key, prefix };
  }

  /** From memory only: "invalid" for a malformed key or a recently unknown one; the row of a key seen in the last
   *  30 s; "stale" for a key known valid before (its row must be read again, but the key is not a guess); null for
   *  a key never seen. */
  peek(apiKey: string): KeyRow | "invalid" | "stale" | null {
    if (!KEY_PATTERN.test(apiKey)) return "invalid";
    const hash = hashKey(apiKey);
    const now = this.ms();
    const miss = this.unknown.peek(hash);
    if (miss !== undefined && now - miss < UNKNOWN_KEY_CACHE_MS) return "invalid";
    const hit = this.known.get(hash);
    if (!hit) return null;
    return now - hit.at < KEY_CACHE_MS ? hit.row : "stale";
  }

  /** The database row (API_KEY_INVALID for a malformed or unknown key); remembered for the caches. */
  async lookup(apiKey: string): Promise<KeyRow> {
    if (!KEY_PATTERN.test(apiKey)) throw new ApiError("API_KEY_INVALID");
    const hash = hashKey(apiKey);
    const flight = this.keyFlights.get(hash);
    if (flight) return flight;
    const p = this.readKey(hash);
    this.keyFlights.set(hash, p);
    try {
      return await p;
    } finally {
      this.keyFlights.delete(hash);
    }
  }

  private async readKey(hash: Hex): Promise<KeyRow> {
    const want = b(hash);
    this.lookups++;
    const [row] = await this.o.sql<
      { key_hash: Buffer; account: Buffer | null; expires_at: string | null }[]
    >`select k.key_hash, l.account, l.expires_at from api_keys k
      left join api_key_links l on l.key_hash = k.key_hash where k.key_hash = ${want}`;
    // The lookup is by SHA-256 (a timing difference there says nothing about the key); the stored hash is compared
    // in constant time as well.
    if (!row || row.key_hash.length !== want.length || !timingSafeEqual(row.key_hash, want)) {
      this.unknown.set(hash, this.ms());
      throw new ApiError("API_KEY_INVALID");
    }
    this.unknown.delete(hash);
    const today = utcDay(this.o.now());
    if (this.used.get(hash) !== today) {
      this.used.set(hash, today);
      await this.o.sql`update api_keys set last_used_day = ${today}::date where key_hash = ${want}`;
    }
    const r: KeyRow = {
      hash,
      account: row.account ? getAddress(`0x${row.account.toString("hex")}`) : null,
      expiresAt: row.expires_at ? Math.floor(fromTs(row.expires_at).getTime() / 1_000) : null,
    };
    this.known.set(hash, { row: r, at: this.ms() });
    return r;
  }

  /** The tier of a row: its account's while the link is live, else 0. */
  async withTier(r: KeyRow): Promise<ResolvedKey> {
    const live = r.account && r.expiresAt !== null && r.expiresAt > this.o.now();
    const account = live ? r.account : null;
    return { hash: r.hash, account, tier: account ? await this.tierOf(account) : 0 };
  }

  /** null for no key; API_KEY_INVALID for a malformed or unknown key. Always reads the database. */
  async resolve(apiKey: string | null): Promise<ResolvedKey | null> {
    if (apiKey === null) return null;
    return this.withTier(await this.lookup(apiKey));
  }

  /** The rate tier is the discount tier: matureOf against tiers(), cached 10 minutes (spec §8.6). When the chain
   *  cannot be read, the last known tier (or 0) is used for 30 seconds, with one warning per such window. */
  async tierOf(account: Address): Promise<number> {
    const hit = this.tiers.get(account);
    if (hit && this.ms() < hit.until) return hit.tier;
    const flight = this.tierFlights.get(account);
    if (flight) return flight;
    const p = this.readTier(account, hit);
    this.tierFlights.set(account, p);
    try {
      return await p;
    } finally {
      this.tierFlights.delete(account);
    }
  }

  private async readTier(
    account: Address,
    hit: { tier: number; until: number } | undefined,
  ): Promise<number> {
    const now = this.ms();
    try {
      const [a, t] = await Promise.all([this.o.chain.account(account), this.o.chain.tiers()]);
      const tier = tierOf(a.matureOf, t);
      this.tiers.set(account, { tier, until: now + TIER_CACHE_MS });
      return tier;
    } catch (e) {
      const tier = hit?.tier ?? 0;
      this.tiers.set(account, { tier, until: now + TIER_FALLBACK_MS });
      if (now - this.tierWarnAt >= TIER_FALLBACK_MS) {
        this.tierWarnAt = now;
        this.o.log?.("warn", "stake tier read failed: the last known tier is used", {
          error: safeErrorText(e),
        });
      }
      return tier;
    }
  }

  /**
   * D45 (amended): the signature over ClosariApiKey(keyHash, account, issuedAt) is recovered locally (EOAs, 7702
   * delegated ones included); otherwise, for an account with code, isValidSignature is called with 300,000 gas and
   * must return 0x1626ba7e. ERC-6492/8010 wrapped signatures are refused, so no caller-chosen code ever runs.
   */
  async verifyLink(
    account: Address,
    issuedAt: number,
    keyHash: Hex,
    signature: Hex,
  ): Promise<boolean> {
    if (isWrappedSignature(signature)) return false;
    const td = linkTypedData(this.o.chainId, keyHash, account, BigInt(issuedAt));
    try {
      if ((await recoverTypedDataAddress({ ...td, signature })) === account) return true;
    } catch {
      // Not a recoverable ECDSA signature: a contract account may still accept it.
    }
    const client = this.o.client;
    if (!client) throw new ApiError("UPSTREAM_RPC");
    let code: Hex | undefined;
    try {
      code = await client.getCode({ address: account });
    } catch {
      throw new ApiError("UPSTREAM_RPC");
    }
    if (!code || code === "0x") return false;
    try {
      const { data } = await client.call({
        to: account,
        data: encodeFunctionData({
          abi: erc1271Abi,
          functionName: "isValidSignature",
          args: [hashTypedData(td), signature],
        }),
        gas: ERC1271_GAS,
      });
      if (!data) return false;
      const magic = decodeFunctionResult({
        abi: erc1271Abi,
        functionName: "isValidSignature",
        data,
      });
      return magic.toLowerCase() === ERC1271_MAGIC;
    } catch (e) {
      if (isTransport(e)) throw new ApiError("UPSTREAM_RPC");
      return false; // a revert, out of gas, or a malformed return
    }
  }

  /** D45: a link lasts 30 days; an account keeps its 3 newest links; a key links one account. */
  async link(
    apiKey: string | null,
    i: { account: Address; issuedAt: number; signature: Hex },
  ): Promise<{ account: Address; tier: number; expiresAt: number }> {
    const who = await this.resolve(apiKey);
    if (!who) throw new ApiError("API_KEY_INVALID");
    if (Math.abs(i.issuedAt - this.o.now()) > ISSUED_SKEW_S)
      throw new ApiError("STAKE_LINK_INVALID", { field: "issuedAt" });
    const account = getAddress(i.account);
    if (!(await this.verifyLink(account, i.issuedAt, who.hash, i.signature)))
      throw new ApiError("STAKE_LINK_INVALID", { field: "signature" });
    const expiresAt = i.issuedAt + LINK_DAYS * 86_400;
    await this.o.sql.begin(async (tx) => {
      // One account's links are written one at a time, so two concurrent links cannot leave four.
      await tx`select pg_advisory_xact_lock(hashtext(${`closari-link:${account.toLowerCase()}`}))`;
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
    // Cached rows of this key and of any key this account just dropped are out of date: marked stale, so the next
    // request reads them again (without charging the caller's IP, as the keys are known).
    for (const [h, v] of [...this.known.entries()])
      if (h === who.hash || v.row.account === account)
        this.known.set(h, { row: v.row, at: Number.NEGATIVE_INFINITY });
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
    const n = r?.n ?? 0;
    if (n > 0) for (const [h] of [...this.known.entries()]) this.known.delete(h);
    return n;
  }
}
