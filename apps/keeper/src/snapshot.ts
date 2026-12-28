import { calendar, leftOut, proof, settlement, steps } from "@closari/core";
import { type Contracts, changeBps, limiter } from "@closari/service";
import type { Address, PublicClient } from "viem";
import {
  aggregatorAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  iStockTokenAbi,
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
  /** The dividend or split step that this day has to wait for, once the bell before it has rung. */
  step?: steps.StepAhead | null;
  /** Why the keeper leaves the day out for now, or for good. */
  hold?: Hold | null;
};
/** `leftOut`: the day is on core's list of days that are left out. `unknownStock`: what the address stands for is not known. `feed`: the multiplier has
 *  changed by more than the feed's own step, and the feed has not written since, so the day would get an old reference. */
export type Hold =
  | { by: "leftOut"; day: leftOut.LeftOutDay }
  | { by: "unknownStock" }
  | { by: "feed"; at: number; changeBps: number };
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
  unlisted: (Session & { token: Address; skipped: boolean; forStep?: boolean })[];
  pool: {
    tradedLive: bigint;
    /** How many of those are in days that `days` leaves out and that are no fault: trading goes on in them or they can still
     *  be settled in time. */
    tradedElsewhere: number;
    maturedQueuePending: boolean;
    reserved: bigint;
    navInstant: bigint;
    /** The most that all markets together may reserve. */
    maxReservedBps?: number;
    freeCash: bigint;
    queueHead: bigint;
    /** Requests in the withdrawal queue, matured or not. */
    queued: number;
  };
  bountyOwed: bigint;
  treasuryOwed: bigint;
  /** On-chain sessions for today and tomorrow (UTC day ids), closeTs 0 when not a trading day. */
  sessions: { today: Session; tomorrow: Session };
};

export type SnapshotCache = {
  /** Immutable per market: kind and haltTs from config(). */
  statics: Map<Address, { kind: number; haltTs: number }>;
  /** A final market's void reason never changes. */
  finals: Map<Address, number>;
};

export type SnapshotCtx = {
  client: PublicClient;
  contracts: Contracts;
  keeper: Address;
  discovery: Discovery;
  cfg: Pick<KeeperConfig, "tokens" | "rpcBatchSize">;
  cache: SnapshotCache;
  /** dayKey()s the keeper has finished with (memory.doneDays). */
  skipDays: ReadonlySet<string>;
  /** Days outside the last sessions, or of other tokens, that still hold a market (old-days.ts). */
  oldDays: Iterable<{ token: Address; dayId: number }>;
  /** The known ex-days, by the addresses of our contracts (default steps.EX_DAYS). */
  exDays?: readonly steps.ExDay[];
  /** Address of our contracts → stock token. */
  stocks: ReadonlyMap<Address, Address>;
  /** The days that are left out (default: none; keeper.ts gives those of the chain). */
  leftOut?: leftOut.LeftOutLists;
};

export const newCache = (): SnapshotCache => ({
  statics: new Map(),
  finals: new Map(),
});
export const dayKey = (token: Address, dayId: number): string => `${token}:${dayId}`;

/** Days, trading or not: the last five sessions are always among them. */
export const LOOKBACK_DAYS = 9;
const LOOKAHEAD_DAYS = 10;
const ZERO = "0x0000000000000000000000000000000000000000";

type Reader = (a: object) => Promise<unknown>;
type Reads = { ctx: SnapshotCtx; read: Reader };

/** `sessions` are trading days in dayId order. Future: those still listable, until an hour before their open (settlement
 *  spec C37), each with the previous session's close (0 if none in view). Past: the last `lookback` of the others. */
export function dayWindow(
  sessions: Session[],
  now: number,
  lookback = 5,
): { past: Session[]; future: (Session & { prevCloseTs: number })[] } {
  const listable = (s: Session) => now < s.openTs - calendar.LISTING_ENDS_BEFORE_OPEN;
  const past = sessions.filter((s) => !listable(s)).slice(-lookback);
  const future: (Session & { prevCloseTs: number })[] = [];
  sessions.forEach((s, i) => {
    if (listable(s))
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
 *  failed read fails the snapshot. What the keeper owes to traders is not in it (payouts.ts): there can be thousands. */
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
  const reads: Reads = { ctx, read };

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
    limits,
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
    read({ address: c.pool, abi: housePoolAbi, functionName: "limits" }),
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
  // Asked only while a listing is due or missing. A token that does not answer settles nothing and holds up nothing: only
  // the known ex-days count then, and the factory asks the token itself.
  const states = new Map<Address, Promise<steps.StepState | null>>();
  const stateOf = (token: Address) => {
    const said = states.get(token) ?? readSteps(read, token).catch(() => null);
    states.set(token, said);
    return said;
  };
  await Promise.all([
    ...candidates
      .filter((c) => !c.skipped && now >= c.prevCloseTs)
      .map(async (c) => {
        c.step = steps.stepAhead(c, await stateOf(c.token), ctx.exDays);
        const asset = listedFlags[tokens.indexOf(c.token)] as { clFeed: Address } | undefined;
        c.hold = await holdOf(reads, c, now, asset?.clFeed);
      }),
    ...unlisted
      .filter((u) => !u.skipped)
      .map(async (u) => {
        const stock = ctx.stocks.get(u.token);
        u.forStep =
          steps.heldForStep(u, await stateOf(u.token), ctx.exDays) ||
          (stock !== undefined && leftOut.leftOut(stock, u.dayId, ctx.leftOut) !== null);
      }),
  ]);
  days.sort((a, b) => a.dayId - b.dayId || a.token.localeCompare(b.token));
  candidates.sort((a, b) => a.dayId - b.dayId || a.token.localeCompare(b.token));

  const known = days.flatMap((d) => d.markets).filter((m) => m.live && m.traded).length;
  const tradedElsewhere =
    (tradedLive as bigint) > BigInt(known)
      ? await countElsewhere(reads, sessions, now, days, tokens)
      : 0;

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
      tradedElsewhere,
      maturedQueuePending: matured as boolean,
      reserved: reserved as bigint,
      navInstant: navInstant as bigint,
      maxReservedBps: Number((limits as readonly unknown[])[1]),
      freeCash: freeCash as bigint,
      queueHead: queueHead as bigint,
      queued: Number((queueTail as bigint) - (queueHead as bigint)),
    },
    bountyOwed: bountyOwed as bigint,
    treasuryOwed: treasuryOwed as bigint,
    sessions: { today: session(today), tomorrow: session(today + 1) },
  };
}

/** The feed writes a round when its price has moved by this much. A smaller change of the multiplier can go without a round for
 *  a day, and is no more than the feed's own accuracy. */
const FEED_STEP_BPS = 50;

async function holdOf(
  { ctx, read }: Reads,
  c: Candidate,
  now: number,
  feed: Address | undefined,
): Promise<Hold | null> {
  const stock = ctx.stocks.get(c.token);
  if (!stock) return { by: "unknownStock" };
  const day = leftOut.leftOut(stock, c.dayId, ctx.leftOut);
  if (day) return { by: "leftOut", day };
  const step = ctx.discovery.multiplierSteps
    .get(stock)
    ?.filter((s) => s.at <= now)
    .at(-1);
  const bps = step ? changeBps(step.from, step.to) : 0;
  if (!step || !feed || bps <= FEED_STEP_BPS) return null;
  // A feed that refuses to answer has no round since the change either. It holds up its own stock's listing and nothing else.
  const updatedAt = await read({
    address: feed,
    abi: aggregatorAbi,
    functionName: "latestRoundData",
  }).then(
    (r) => (r as readonly [bigint, bigint, bigint, bigint, bigint])[3],
    (e) => {
      if (proof.isRevert(e)) return 0n;
      throw e;
    },
  );
  return Number(updatedAt) < step.at ? { by: "feed", at: step.at, changeBps: bps } : null;
}

async function readSteps(read: Reader, token: Address): Promise<steps.StepState> {
  const ask = (functionName: string) =>
    read({ address: token, abi: iStockTokenAbi, functionName }) as Promise<bigint>;
  const [uiMultiplier, newUIMultiplier, effectiveAt] = await Promise.all([
    ask("uiMultiplier"),
    ask("newUIMultiplier"),
    ask("effectiveAt"),
  ]);
  return { uiMultiplier, newUIMultiplier, effectiveAt };
}

/** The traded markets that are not swept, in the days that the snapshot does not have: the next one, which trades from its
 *  listing in the evening on, and those that somebody else listed for a token that TOKENS leaves out. A day whose settle window
 *  has ended is not among them: it is for old-days.ts to find. */
async function countElsewhere(
  r: Reads,
  sessions: Session[],
  now: number,
  days: DaySnap[],
  tokens: Address[],
): Promise<number> {
  const { ctx, read } = r;
  const { contracts: c, discovery } = ctx;
  const have = new Set(days.map((d) => dayKey(d.token, d.dayId)));
  // A day can be listed only once the session before it has closed.
  const open = sessions.filter(
    (s, i) => now <= s.closeTs + settlement.SETTLE_WINDOW && (sessions[i - 1]?.closeTs ?? 0) <= now,
  );
  const every = [...new Set([...tokens, ...discovery.tokens.keys()])];
  const counts = await Promise.all(
    every.flatMap((token) =>
      open
        .filter((s) => !have.has(dayKey(token, s.dayId)))
        .map(async ({ dayId }) => {
          const { markets } = (await read({
            address: c.factory,
            abi: marketFactoryAbi,
            functionName: "dayInfo",
            args: [token, dayId],
          })) as { markets: readonly Address[] };
          const infos = (await Promise.all(
            markets
              .filter((m) => m !== ZERO)
              .map((m) =>
                read({
                  address: c.pool,
                  abi: housePoolAbi,
                  functionName: "marketInfo",
                  args: [m],
                }),
              ),
          )) as (readonly [bigint, bigint, bigint, boolean, boolean])[];
          return infos.filter(([, , , live, traded]) => live && traded).length;
        }),
    ),
  );
  return counts.reduce((a, b) => a + b, 0);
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
  };
}
