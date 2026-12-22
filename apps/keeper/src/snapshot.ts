import { type Contracts, type Logger, limiter, safeErrorText } from "@closari/service";
import type { Address, PublicClient } from "viem";
import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "./abis.ts";
import type { KeeperConfig } from "./config.ts";
import type { Discovery } from "./discovery.ts";
import { State, utcDay } from "./time.ts";

export type Session = { dayId: number; openTs: number; closeTs: number };
export type CloseSnap = {
  final: boolean;
  dayVoid: number;
  /** The close round; 0 when the day expired (NO_PRICE) or is not final. */
  roundId: bigint;
  price8: bigint;
};
export type Claim = { account: Address; amount: bigint };
export type MarketSnap = {
  address: Address;
  index: number;
  kind: number; // IMarketFactory.Kind: ABOVE 0, RANGE 1
  haltTs: number;
  state: number; // Trading 0, Resolved 1, Voided 2
  feeEscrow: bigint;
  live: boolean; // still registered live in the pool (not swept)
  traded: boolean;
  voidReason: number; // 0 unless Voided
  claims: Claim[]; // accounts with claimable > 0 (only when final and CLAIM_TRADERS)
  /** The claims could not be read this time: `claims` is empty, and that says nothing. */
  claimsUnread?: boolean;
};
export type DaySnap = {
  token: Address;
  dayId: number;
  openTs: number;
  closeTs: number;
  clFeed: Address;
  refPrice8: bigint;
  marketCount: number; // DayInfo.markets.length, empty slots included
  markets: MarketSnap[]; // non-empty slots only
  close: CloseSnap;
};
export type Candidate = {
  token: Address;
  dayId: number;
  openTs: number;
  closeTs: number;
  prevCloseTs: number;
  skipped: boolean;
};
export type Snapshot = {
  now: number;
  blockNumber: bigint;
  keeper: Address;
  balance: bigint;
  listingPaused: boolean;
  tokens: { token: Address; listed: boolean }[];
  days: DaySnap[];
  candidates: Candidate[];
  /** The tokens without a listing in the session that is open now: too late to list. */
  unlisted: (Session & { token: Address; skipped: boolean })[];
  pool: {
    tradedLive: bigint;
    maturedQueuePending: boolean;
    reserved: bigint;
    navInstant: bigint;
    freeCash: bigint;
    queueHead: bigint;
    /** Requests in the withdrawal queue, matured or not. */
    queued: number;
  };
  bountyOwed: bigint;
  treasuryOwed: bigint;
  owedWithdrawals: { receiver: Address; amount: bigint }[];
  /** Deferred trader claims on markets outside `days`, up to CLAIM_MAX_AGE_DAYS old. */
  deferredClaims: { market: Address; dayId: number; claims: Claim[] }[];
  /** On-chain sessions for today and tomorrow (UTC day ids), closeTs 0 when not a trading day. */
  sessions: { today: Session; tomorrow: Session };
};

export type SnapshotCache = {
  /** Immutable per market: kind and haltTs from config(). */
  statics: Map<Address, { kind: number; haltTs: number }>;
  /** A final market's void reason never changes. */
  finals: Map<Address, number>;
  /** Per market, the accounts whose claimable was 0 once it was final: it stays 0. */
  zeroClaims: Map<Address, Set<Address>>;
};

export type SnapshotCtx = {
  client: PublicClient;
  contracts: Contracts;
  keeper: Address;
  discovery: Discovery;
  cfg: Pick<KeeperConfig, "tokens" | "claimTraders" | "claimMaxAgeDays" | "rpcBatchSize">;
  log: Logger;
  cache: SnapshotCache;
  /** dayKey()s the keeper has finished with (memory.doneDays). */
  skipDays: ReadonlySet<string>;
  /** Days outside the last sessions, or of other tokens, that still hold a market (old-days.ts). */
  oldDays: Iterable<{ token: Address; dayId: number }>;
};

export const newCache = (): SnapshotCache => ({
  statics: new Map(),
  finals: new Map(),
  zeroClaims: new Map(),
});
export const dayKey = (token: Address, dayId: number): string => `${token}:${dayId}`;

/** Days, trading or not: the last five sessions are always among them. */
export const LOOKBACK_DAYS = 9;
const LOOKAHEAD_DAYS = 10;
const ZERO = "0x0000000000000000000000000000000000000000";

type Reader = (a: object) => Promise<unknown>;
type Reads = { ctx: SnapshotCtx; read: Reader; unread: { what: string; error: unknown }[] };

/** `sessions` are trading days in dayId order. Past: the last `lookback` whose open has passed. Future: those still
 *  listable (now < openTs), each with the previous session's close (0 if none in view). */
export function dayWindow(
  sessions: Session[],
  now: number,
  lookback = 5,
): { past: Session[]; future: (Session & { prevCloseTs: number })[] } {
  const past = sessions.filter((s) => s.openTs <= now).slice(-lookback);
  const future: (Session & { prevCloseTs: number })[] = [];
  sessions.forEach((s, i) => {
    if (now < s.openTs)
      future.push({ ...s, prevCloseTs: i > 0 ? (sessions[i - 1]?.closeTs ?? 0) : 0 });
  });
  return { past, future };
}

const closeSnap = (r: {
  price8: bigint;
  roundId: bigint;
  final_: boolean;
  dayVoid: number;
}): CloseSnap => ({
  final: r.final_,
  dayVoid: Number(r.dayVoid),
  roundId: r.roundId,
  price8: r.price8,
});

/** Every read is of `block`, so the parts of a snapshot fit together, and no more run at once than one batch holds. A
 *  failed read fails the snapshot, except claims and deferred payouts: they are left out, and wait for the next one. */
export async function takeSnapshot(
  ctx: SnapshotCtx,
  block: { number: bigint; timestamp: bigint },
): Promise<Snapshot> {
  const { client, contracts: c, discovery } = ctx;
  const now = Number(block.timestamp);
  const today = utcDay(now);
  const gate = limiter(ctx.cfg.rpcBatchSize);
  const at = { blockNumber: block.number };
  const read: Reader = (a) => gate(() => client.readContract({ ...a, ...at } as never));
  const reads: Reads = { ctx, read, unread: [] };

  const ids = Array.from(
    { length: LOOKBACK_DAYS + LOOKAHEAD_DAYS + 1 },
    (_, i) => today - LOOKBACK_DAYS + i,
  );
  const rawSessions = (await Promise.all(
    ids.map((d) =>
      read({ address: c.calendar, abi: exchangeCalendarAbi, functionName: "session", args: [d] }),
    ),
  )) as { openTs: bigint; closeTs: bigint }[];
  const all: Session[] = ids.map((dayId, i) => ({
    dayId,
    openTs: Number(rawSessions[i]?.openTs ?? 0n),
    closeTs: Number(rawSessions[i]?.closeTs ?? 0n),
  }));
  const sessions = all.filter((s) => s.closeTs !== 0);
  const { past, future } = dayWindow(sessions, now);

  // Listed or not: the planner lists only a token whose flag (read below) is set, and finishes every token's days.
  const tokens = ctx.cfg.tokens ?? [...discovery.tokens.keys()];
  const [
    listedFlags,
    listingPaused,
    tradedLive,
    matured,
    reserved,
    navInstant,
    freeCash,
    queueHead,
    queueTail,
    bountyOwed,
    treasuryOwed,
    balance,
  ] = await Promise.all([
    Promise.all(
      tokens.map((t) =>
        read({
          address: c.allowList,
          abi: stockTokenAllowListAbi,
          functionName: "asset",
          args: [t],
        }),
      ),
    ),
    read({ address: c.factory, abi: marketFactoryAbi, functionName: "listingPaused" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "tradedLiveMarkets" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "maturedQueuePending" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "reserved" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "navInstant" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "freeCash" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "queueHead" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "queueTail" }),
    read({ address: c.router, abi: feeRouterAbi, functionName: "bountyOwed", args: [ctx.keeper] }),
    read({ address: c.router, abi: feeRouterAbi, functionName: "treasuryOwed" }),
    gate(() => client.getBalance({ address: ctx.keeper, ...at })),
  ]);

  const days: DaySnap[] = [];
  const candidates: Candidate[] = [];
  const unlisted: Snapshot["unlisted"] = [];
  const isSkipped = (token: Address, dayId: number) =>
    read({
      address: c.factory,
      abi: marketFactoryAbi,
      functionName: "isSkipped",
      args: [token, dayId],
    }) as Promise<boolean>;
  const recent = new Set(tokens.flatMap((t) => past.map((s) => dayKey(t, s.dayId))));
  const old = [...ctx.oldDays].filter((d) => !recent.has(dayKey(d.token, d.dayId)));
  await Promise.all([
    ...old.map(async ({ token, dayId }) => {
      const d = await readDay(reads, token, dayId);
      if (d) days.push(d);
    }),
    ...tokens.flatMap((token) => [
      ...past
        .filter((s) => !ctx.skipDays.has(dayKey(token, s.dayId)))
        .map(async (s) => {
          const d = await readDay(reads, token, s.dayId);
          if (d) days.push(d);
          else if (now < s.closeTs)
            unlisted.push({ ...s, token, skipped: await isSkipped(token, s.dayId) });
        }),
      ...future.map(async (s) => {
        const [info, skipped] = (await Promise.all([
          read({
            address: c.factory,
            abi: marketFactoryAbi,
            functionName: "dayInfo",
            args: [token, s.dayId],
          }),
          isSkipped(token, s.dayId),
        ])) as [{ createdTs: bigint }, boolean];
        if (info.createdTs === 0n)
          candidates.push({
            token,
            dayId: s.dayId,
            openTs: s.openTs,
            closeTs: s.closeTs,
            prevCloseTs: s.prevCloseTs,
            skipped,
          });
      }),
    ]),
  ]);
  days.sort((a, b) => a.dayId - b.dayId || a.token.localeCompare(b.token));
  candidates.sort((a, b) => a.dayId - b.dayId || a.token.localeCompare(b.token));

  const covered = new Set(days.flatMap((d) => d.markets.map((m) => m.address)));
  const deferredClaims: Snapshot["deferredClaims"] = [];
  if (ctx.cfg.claimTraders) {
    await Promise.all(
      [...discovery.deferredClaims].map(async ([market, accounts]) => {
        const info = discovery.markets.get(market);
        if (!info || covered.has(market) || info.dayId < today - ctx.cfg.claimMaxAgeDays) return;
        const claims = await readClaims(reads, market, [...accounts]);
        if (claims?.length) deferredClaims.push({ market, dayId: info.dayId, claims });
      }),
    );
  }

  const owedWithdrawals: Snapshot["owedWithdrawals"] = [];
  await Promise.all(
    [...discovery.deferredReceivers].map(async (receiver) => {
      try {
        const amount = (await read({
          address: c.pool,
          abi: housePoolAbi,
          functionName: "owedWithdrawal",
          args: [receiver],
        })) as bigint;
        // Paid: a later deferral emits WithdrawDeferred again.
        if (amount === 0n) discovery.deferredReceivers.delete(receiver);
        else owedWithdrawals.push({ receiver, amount });
      } catch (error) {
        reads.unread.push({ what: `owedWithdrawal ${receiver}`, error });
      }
    }),
  );
  const [failed] = reads.unread;
  if (failed)
    ctx.log("warn", "payouts not read; they wait for the next tick", {
      reads: reads.unread.length,
      example: failed.what,
      error: safeErrorText(failed.error),
    });

  const session = (dayId: number): Session =>
    all.find((s) => s.dayId === dayId) ?? { dayId, openTs: 0, closeTs: 0 };
  return {
    now,
    blockNumber: block.number,
    keeper: ctx.keeper,
    balance,
    listingPaused: listingPaused as boolean,
    tokens: tokens.map((token, i) => ({
      token,
      listed: Boolean((listedFlags[i] as { listed: boolean }).listed),
    })),
    days,
    candidates,
    unlisted,
    pool: {
      tradedLive: tradedLive as bigint,
      maturedQueuePending: matured as boolean,
      reserved: reserved as bigint,
      navInstant: navInstant as bigint,
      freeCash: freeCash as bigint,
      queueHead: queueHead as bigint,
      queued: Number((queueTail as bigint) - (queueHead as bigint)),
    },
    bountyOwed: bountyOwed as bigint,
    treasuryOwed: treasuryOwed as bigint,
    owedWithdrawals,
    deferredClaims,
    sessions: { today: session(today), tomorrow: session(today + 1) },
  };
}

async function readDay(r: Reads, token: Address, dayId: number): Promise<DaySnap | null> {
  const { read } = r;
  const { contracts: c } = r.ctx;
  const info = (await read({
    address: c.factory,
    abi: marketFactoryAbi,
    functionName: "dayInfo",
    args: [token, dayId],
  })) as {
    createdTs: bigint;
    openTs: bigint;
    closeTs: bigint;
    clFeed: Address;
    refPrice8: bigint;
    markets: readonly Address[];
  };
  if (info.createdTs === 0n) return null;
  const close = (await read({
    address: c.oracle,
    abi: settlementOracleAbi,
    functionName: "closeResult",
    args: [token, dayId],
  })) as Parameters<typeof closeSnap>[0];
  const markets = (
    await Promise.all(info.markets.map((m, index) => (m === ZERO ? null : readMarket(r, m, index))))
  ).filter((m): m is MarketSnap => m !== null);
  return {
    token,
    dayId,
    openTs: Number(info.openTs),
    closeTs: Number(info.closeTs),
    clFeed: info.clFeed,
    refPrice8: info.refPrice8,
    marketCount: info.markets.length,
    markets,
    close: closeSnap(close),
  };
}

async function readMarket(r: Reads, address: Address, index: number): Promise<MarketSnap> {
  const { ctx, read } = r;
  const { contracts: c, cache } = ctx;
  let st = cache.statics.get(address);
  if (!st) {
    const cfg = (await read({ address, abi: iLMSRMarketAbi, functionName: "config" })) as {
      kind: number;
      haltTs: bigint;
    };
    st = { kind: Number(cfg.kind), haltTs: Number(cfg.haltTs) };
    cache.statics.set(address, st);
  }
  const [state, feeEscrow, info] = (await Promise.all([
    read({ address, abi: iLMSRMarketAbi, functionName: "state" }),
    read({ address, abi: iLMSRMarketAbi, functionName: "feeEscrow" }),
    read({ address: c.pool, abi: housePoolAbi, functionName: "marketInfo", args: [address] }),
  ])) as [number, bigint, readonly [bigint, bigint, bigint, boolean, boolean]];
  let voidReason = 0;
  if (Number(state) !== State.Trading) {
    const cached = cache.finals.get(address);
    if (cached !== undefined) voidReason = cached;
    else {
      const [, reason] = (await read({
        address,
        abi: iLMSRMarketAbi,
        functionName: "finalInfo",
      })) as readonly [number, number, readonly bigint[]];
      voidReason = Number(reason);
      cache.finals.set(address, voidReason);
    }
  }
  const claims =
    ctx.cfg.claimTraders && Number(state) !== State.Trading
      ? await readClaims(r, address, [
          ...(ctx.discovery.traders.get(address) ?? []),
          ...(ctx.discovery.deferredClaims.get(address) ?? []),
        ])
      : [];
  return {
    address,
    index,
    kind: st.kind,
    haltTs: st.haltTs,
    state: Number(state),
    feeEscrow,
    live: info[3],
    traded: info[4],
    voidReason,
    claims: claims ?? [],
    ...(claims === null ? { claimsUnread: true } : {}),
  };
}

/** claimable(account) for a final market, skipping accounts already seen at 0. Null when a read failed. */
async function readClaims(r: Reads, market: Address, accounts: Address[]): Promise<Claim[] | null> {
  const zero = r.ctx.cache.zeroClaims.get(market) ?? new Set<Address>();
  const todo = [...new Set(accounts)].filter((a) => !zero.has(a));
  if (todo.length === 0) return [];
  let amounts: bigint[];
  try {
    amounts = (await Promise.all(
      todo.map((a) =>
        r.read({ address: market, abi: iLMSRMarketAbi, functionName: "claimable", args: [a] }),
      ),
    )) as bigint[];
  } catch (error) {
    r.unread.push({ what: `claimable ${market}`, error });
    return null;
  }
  const out: Claim[] = [];
  todo.forEach((account, i) => {
    const amount = amounts[i] ?? 0n;
    if (amount > 0n) out.push({ account, amount });
    else zero.add(account);
  });
  r.ctx.cache.zeroClaims.set(market, zero);
  return out;
}
