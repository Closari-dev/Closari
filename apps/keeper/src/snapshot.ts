import type { Contracts } from "@closari/service";
import type { Address, Hex, PublicClient } from "viem";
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
import { LIST_CUTOFF, State, utcDay } from "./time.ts";

export type Session = { dayId: number; openTs: number; closeTs: number };
export type PriceResultSnap = {
  tier: number;
  final: boolean;
  firstSubmitTs: number;
  dayVoid: number;
};
export type Claim = { account: Address; amount: bigint };
export type MarketSnap = {
  address: Address;
  index: number;
  kind: number; // IMarketFactory.Kind: ABOVE 0, RANGE 1, UPDOWN 2
  haltTs: number;
  state: number; // Trading 0, Resolved 1, Voided 2
  feeEscrow: bigint;
  live: boolean; // still registered live in the pool (not swept)
  traded: boolean;
  voidReason: number; // 0 unless Voided
  claims: Claim[]; // accounts with claimable > 0 (only when final and CLAIM_TRADERS)
};
export type DaySnap = {
  token: Address;
  dayId: number;
  openTs: number;
  closeTs: number;
  pythId: Hex;
  clFeed: Address;
  refPrice8: bigint;
  marketCount: number; // DayInfo.markets.length, empty slots included
  markets: MarketSnap[]; // non-empty slots only
  upDown: MarketSnap | null; // the last slot when it is an UPDOWN market
  close: PriceResultSnap;
  open: PriceResultSnap;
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
  pool: {
    tradedLive: bigint;
    maturedQueuePending: boolean;
    reserved: bigint;
    navInstant: bigint;
    freeCash: bigint;
    queueHead: bigint;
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
  /** `${market}:${account}` pairs whose claimable was 0 once the market was final: it stays 0. */
  zeroClaims: Set<string>;
};

export type SnapshotCtx = {
  client: PublicClient;
  contracts: Contracts;
  keeper: Address;
  discovery: Discovery;
  cfg: Pick<KeeperConfig, "tokens" | "claimTraders" | "claimMaxAgeDays">;
  cache: SnapshotCache;
  /** dayKey()s the keeper has finished with (memory.doneDays). */
  skipDays: ReadonlySet<string>;
};

export const newCache = (): SnapshotCache => ({
  statics: new Map(),
  finals: new Map(),
  zeroClaims: new Set(),
});
export const dayKey = (token: Address, dayId: number): string => `${token}:${dayId}`;

const LOOKBACK_DAYS = 9;
const LOOKAHEAD_DAYS = 10;
const ZERO = "0x0000000000000000000000000000000000000000";

type Reader = (a: unknown) => Promise<unknown>;
const reader = (client: PublicClient): Reader => client.readContract.bind(client) as Reader;

/** `sessions` are trading days in dayId order. Past: the last `lookback` whose open has passed. Future: those still
 *  listable (now < closeTs − LIST_CUTOFF), each with the previous session's close (0 if none in view). */
export function dayWindow(
  sessions: Session[],
  now: number,
  lookback = 5,
): { past: Session[]; future: (Session & { prevCloseTs: number })[] } {
  const past = sessions.filter((s) => s.openTs <= now).slice(-lookback);
  const future: (Session & { prevCloseTs: number })[] = [];
  sessions.forEach((s, i) => {
    if (now < s.closeTs - LIST_CUTOFF)
      future.push({ ...s, prevCloseTs: i > 0 ? (sessions[i - 1]?.closeTs ?? 0) : 0 });
  });
  return { past, future };
}

const priceResult = (r: {
  tier: number;
  final_: boolean;
  firstSubmitTs: bigint;
  dayVoid: number;
}): PriceResultSnap => ({
  tier: Number(r.tier),
  final: r.final_,
  firstSubmitTs: Number(r.firstSubmitTs),
  dayVoid: Number(r.dayVoid),
});

export async function takeSnapshot(
  ctx: SnapshotCtx,
  block: { number: bigint; timestamp: bigint },
): Promise<Snapshot> {
  const { client, contracts: c, discovery } = ctx;
  const now = Number(block.timestamp);
  const today = utcDay(now);
  const read = reader(client);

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

  const tokens = ctx.cfg.tokens ?? discovery.listedTokens();
  const [
    listedFlags,
    listingPaused,
    tradedLive,
    matured,
    reserved,
    navInstant,
    freeCash,
    queueHead,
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
    read({ address: c.router, abi: feeRouterAbi, functionName: "bountyOwed", args: [ctx.keeper] }),
    read({ address: c.router, abi: feeRouterAbi, functionName: "treasuryOwed" }),
    client.getBalance({ address: ctx.keeper }),
  ]);

  const days: DaySnap[] = [];
  const candidates: Candidate[] = [];
  await Promise.all(
    tokens.flatMap((token) => [
      ...past
        .filter((s) => !ctx.skipDays.has(dayKey(token, s.dayId)))
        .map(async (s) => {
          const d = await readDay(ctx, token, s);
          if (d) days.push(d);
        }),
      ...future.map(async (s) => {
        const [info, skipped] = (await Promise.all([
          read({
            address: c.factory,
            abi: marketFactoryAbi,
            functionName: "dayInfo",
            args: [token, s.dayId],
          }),
          read({
            address: c.factory,
            abi: marketFactoryAbi,
            functionName: "isSkipped",
            args: [token, s.dayId],
          }),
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
  );
  days.sort((a, b) => a.dayId - b.dayId || a.token.localeCompare(b.token));
  candidates.sort((a, b) => a.dayId - b.dayId || a.token.localeCompare(b.token));

  const covered = new Set(days.flatMap((d) => d.markets.map((m) => m.address)));
  const deferredClaims: Snapshot["deferredClaims"] = [];
  if (ctx.cfg.claimTraders) {
    await Promise.all(
      [...discovery.deferredClaims].map(async ([market, accounts]) => {
        const info = discovery.markets.get(market);
        if (!info || covered.has(market) || info.dayId < today - ctx.cfg.claimMaxAgeDays) return;
        const claims = await readClaims(ctx, market, [...accounts]);
        if (claims.length) deferredClaims.push({ market, dayId: info.dayId, claims });
      }),
    );
  }

  const owedWithdrawals = (
    await Promise.all(
      [...discovery.deferredReceivers].map(async (receiver) => ({
        receiver,
        amount: (await read({
          address: c.pool,
          abi: housePoolAbi,
          functionName: "owedWithdrawal",
          args: [receiver],
        })) as bigint,
      })),
    )
  ).filter((w) => w.amount > 0n);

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
    pool: {
      tradedLive: tradedLive as bigint,
      maturedQueuePending: matured as boolean,
      reserved: reserved as bigint,
      navInstant: navInstant as bigint,
      freeCash: freeCash as bigint,
      queueHead: queueHead as bigint,
    },
    bountyOwed: bountyOwed as bigint,
    treasuryOwed: treasuryOwed as bigint,
    owedWithdrawals,
    deferredClaims,
    sessions: { today: session(today), tomorrow: session(today + 1) },
  };
}

async function readDay(ctx: SnapshotCtx, token: Address, s: Session): Promise<DaySnap | null> {
  const { contracts: c } = ctx;
  const read = reader(ctx.client);
  const info = (await read({
    address: c.factory,
    abi: marketFactoryAbi,
    functionName: "dayInfo",
    args: [token, s.dayId],
  })) as {
    createdTs: bigint;
    openTs: bigint;
    closeTs: bigint;
    pythId: Hex;
    clFeed: Address;
    refPrice8: bigint;
    markets: readonly Address[];
  };
  if (info.createdTs === 0n) return null;
  const [close, open] = (await Promise.all([
    read({
      address: c.oracle,
      abi: settlementOracleAbi,
      functionName: "closeResult",
      args: [token, s.dayId],
    }),
    read({
      address: c.oracle,
      abi: settlementOracleAbi,
      functionName: "openResult",
      args: [token, s.dayId],
    }),
  ])) as [Parameters<typeof priceResult>[0], Parameters<typeof priceResult>[0]];
  const markets = (
    await Promise.all(
      info.markets.map((m, index) => (m === ZERO ? null : readMarket(ctx, m, index))),
    )
  ).filter((m): m is MarketSnap => m !== null);
  const last = markets[markets.length - 1];
  const upDown = last && last.index === info.markets.length - 1 && last.kind === 2 ? last : null;
  return {
    token,
    dayId: s.dayId,
    openTs: Number(info.openTs),
    closeTs: Number(info.closeTs),
    pythId: info.pythId,
    clFeed: info.clFeed,
    refPrice8: info.refPrice8,
    marketCount: info.markets.length,
    markets,
    upDown,
    close: priceResult(close),
    open: priceResult(open),
  };
}

async function readMarket(ctx: SnapshotCtx, address: Address, index: number): Promise<MarketSnap> {
  const { contracts: c, cache } = ctx;
  const read = reader(ctx.client);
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
      ? await readClaims(ctx, address, [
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
    claims,
  };
}

/** claimable(account) for a final market, skipping pairs already seen at 0. */
async function readClaims(
  ctx: SnapshotCtx,
  market: Address,
  accounts: Address[],
): Promise<Claim[]> {
  const read = reader(ctx.client);
  const todo = [...new Set(accounts)].filter((a) => !ctx.cache.zeroClaims.has(`${market}:${a}`));
  const amounts = (await Promise.all(
    todo.map((a) =>
      read({ address: market, abi: iLMSRMarketAbi, functionName: "claimable", args: [a] }),
    ),
  )) as bigint[];
  const out: Claim[] = [];
  todo.forEach((account, i) => {
    const amount = amounts[i] ?? 0n;
    if (amount > 0n) out.push({ account, amount });
    else ctx.cache.zeroClaims.add(`${market}:${account}`);
  });
  return out;
}
