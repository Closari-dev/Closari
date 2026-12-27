// biome-ignore-all lint/suspicious/noExplicitAny: it reaches into the stub chain's private parts and changes them
// biome-ignore-all lint/style/noNonNullAssertion: fixed lists
// A chain that follows the launch: some of its stocks with three markets a day each, or as many as a run says, the real sessions, the listing rules of m9,
// trades from the listing until 9:30, fees, claims, gas that is paid, and a pool that can lose money.
import { calendar, chain } from "@closari/core";
import { ALERT_CODES, createAlerts, jsonLogger } from "@closari/service";
import { liveView } from "@closari/service/testing";
import type { Address } from "viem";
import { encodeErrorResult } from "viem";
import { unlistedSessions } from "../../../indexer/src/monitor/next-listing.ts";
import { ERROR_ABI, marketFactoryAbi } from "../../src/abis.ts";
import { loadConfig } from "../../src/config.ts";
import { createKeeper, type Keeper } from "../../src/keeper.ts";
import { addr, CLOSE } from "../unit/fixtures.ts";
import { FACTORY, StubChain } from "../unit/stub-chain.ts";

// The run plays chain 8453, where a stock has the view that core names.
export const STOCKS = [0, 1, 2].map((i) => liveView(i, addr(0xa1 + i)));
export const OTHER = addr(0xa4);
/** As many as the launch has. */
export const LAUNCH = chain.LAUNCH_STOCKS.map((_, i) => liveView(i, addr(0xb1 + i)));
const NAME: Record<string, string> = Object.fromEntries([
  ...[STOCKS, LAUNCH].flatMap((all) => all.map((a, i) => [a, chain.LAUNCH_STOCKS[i]?.ticker])),
  [OTHER, "OTHER"],
]);
const nameOf = (a: string) =>
  NAME[Object.keys(NAME).find((x) => x.toLowerCase() === a.toLowerCase()) ?? ""];
const GAS: Record<string, bigint> = {
  listDay: 2_300_000n,
  settleClose: 175_000n,
  settleMarkets: 550_000n,
  distribute: 208_000n,
  sweep: 224_000n,
  processQueue: 123_000n,
  claimMany: 155_000n,
};
/** With one market a stock, as small.e2e.test.ts measures it. */
const GAS_OF_ONE: Record<string, bigint> = {
  ...GAS,
  listDay: 960_000n,
  settleClose: 149_000n,
  settleMarkets: 172_000n,
  distribute: 160_000n,
  sweep: 165_000n,
  claimMany: 107_000n,
};
const refusal = (errorName: string) => {
  const e: any = ERROR_ABI.find((x: any) => x.name === errorName);
  const args = e.inputs.map((i: any) => (i.type === "address" ? addr(0) : 0n));
  return {
    code: 3,
    message: "execution reverted",
    data: encodeErrorResult({ abi: ERROR_ABI, errorName, args } as never),
  };
};
export const ts = (c: any): number => CLOSE + c.now;
const sessionOf = (dayId: number): any => calendar.sessionFor(calendar.isoOf(dayId));
export const HOUR = 3_600;

/** What the template and the budgets give: `perStock` markets of `budget` USDC. */
/** `reservedBps`: the most the pool may reserve, its maxReservedBps. */
export type Size = { perStock: number; budget: number; wallet: bigint; reservedBps: number };
const NINE: Size = { perStock: 3, budget: 140, wallet: 10n ** 17n, reservedBps: 5_000 };

export function weekChain(
  tokens: Address[],
  start: number,
  nav: number,
  history = 1,
  { perStock, budget, wallet, reservedBps }: Size = NINE,
) {
  const c = new StubChain(tokens) as any;
  c.days.clear();
  c.logs.length = 0;
  c.now = start - CLOSE;
  c.chainId = 8453;
  c.baseFee = 20_000_000n; // 0.02 gwei
  c.balance = wallet;
  c.since = start - history * 86_400;
  const pool = {
    nav,
    treasury: 0n,
    bounty: 0n,
    paidGas: 0n,
    request: null as null | number,
    opened: 0,
  };
  c.pool = pool;
  // One block a second, counted from a day before the start: the stub's own count begins in November.
  const zero = start - history * 86_400;
  c.block = () => BigInt(ts(c) - zero);
  const result = c.result.bind(c);
  c.result = (method: string, params: unknown[]) => {
    const r = result(method, params);
    if (method !== "eth_getBlockByNumber") return r;
    const n = String(params[0]).startsWith("0x") ? BigInt(params[0] as string) : c.block();
    return {
      ...r,
      number: `0x${n.toString(16)}`,
      timestamp: `0x${(BigInt(zero) + n).toString(16)}`,
    };
  };
  c.setListed(true, 1n);
  const slots = (token: string, dayId: number): any[] =>
    Array.from({ length: perStock }, (_, i) => i)
      .map((i) => c.days.get(`${token.toLowerCase()}:${dayId}${i ? `:${i}` : ""}`))
      .filter(Boolean);
  c.slots = slots;
  c.openDay = (token: Address, dayId: number) => {
    const markets: Address[] = [];
    for (let i = 0; i < perStock; i++) {
      const market = addr(
        0x1000_0000 * (i + 1) + Number(BigInt(token) & 0xffn) * 0x10_0000 + dayId,
      );
      markets.push(market);
      c.days.set(`${token.toLowerCase()}:${dayId}${i ? `:${i}` : ""}`, {
        token,
        dayId,
        market,
        slot: i,
        close: { final_: false, roundId: 0n, price8: 0n, dayVoid: 0 },
        state: 0,
        live: true,
        traded: false,
        claimable: new Map(),
        fees: 0n,
        tie: false,
        listedAt: ts(c),
      });
    }
    c.log(c.block(), FACTORY, marketFactoryAbi, "DayListed", { token, dayId, markets });
  };
  const live = () => [...c.days.values()].filter((d: any) => d.live && d.traded);
  // HousePool.freezeFrom: half an hour before the halt of the traded market that halts next.
  const freezeFrom = () => Math.min(...live().map((d: any) => sessionOf(d.dayId).openTs - 1_800));
  const matured = () =>
    c.queue.head < c.queue.tail &&
    pool.request !== null &&
    (pool.request < pool.opened || ts(c) >= pool.request + 86_400);
  c.reserved = () => budget * [...c.days.values()].filter((d: any) => d.live).length;

  const read = c.read.bind(c);
  c.read = (name: string, args: any[], to: Address) => {
    const m: any = c.marketAt(to);
    const usdg = (n: number) => BigInt(Math.round(n * 1e6));
    switch (name) {
      case "dayInfo": {
        const ds = slots(String(args[0]), Number(args[1]));
        const v = read(name, args, to);
        return v && { ...v, createdTs: BigInt(ds[0].listedAt), markets: ds.map((d) => d.market) };
      }
      case "feeEscrow":
        return m?.fees ?? 0n;
      case "finalInfo":
        return [0n, BigInt(m?.state === 2 ? m.close.dayVoid || (m.tie ? 3 : 0) : 0)];
      case "bountyOwed":
        return pool.bounty;
      case "treasuryOwed":
        return pool.treasury;
      case "navInstant":
        return usdg(pool.nav);
      case "freeCash":
        return usdg(pool.nav - c.reserved());
      case "reserved":
        return usdg(c.reserved());
      case "limits":
        return [500n, BigInt(reservedBps), 25n];
      case "maturedQueuePending":
        return matured();
    }
    return read(name, args, to);
  };
  c.revert = (name: string, args: any[], to: Address) => {
    const m: any = c.marketAt(to);
    const t = ts(c);
    const dated = ["listDay", "settleClose", "voidExpired", "settleMarkets"].includes(name);
    const s = dated ? sessionOf(Number(args[1])) : null;
    const d: any = dated && c.dayAt(args);
    let e: string | undefined = c.refuse[name];
    if (name === "listDay") {
      let p = Number(args[1]) - 1;
      while (!sessionOf(p)) p--;
      const pd: any = c.dayAt([args[0], p]);
      e ??= d
        ? "AlreadyListed"
        : t < sessionOf(p).closeTs
          ? "TooEarly"
          : t + HOUR >= s.openTs
            ? "TooLate"
            : matured()
              ? "QueuePending"
              : t >= freezeFrom()
                ? "SweepsPending"
                : pd && !pd.close.final_
                  ? "PreviousDayNotFinal"
                  : t - c.round > 87_300
                    ? "ReferenceStale"
                    : budget * 20 > pool.nav
                      ? "NoMarketsOpened"
                      : (c.reserved() + perStock * budget) * 10_000 > pool.nav * reservedBps
                        ? "ReserveCapExceeded"
                        : undefined;
    }
    if (name === "settleClose")
      e ??=
        t <= s.closeTs + 300
          ? "TooEarly"
          : t > s.closeTs + 7_200
            ? "TooLate"
            : d.close.final_
              ? "AlreadyFinal"
              : undefined;
    if (name === "voidExpired")
      e ??= t <= s.closeTs + 7_200 ? "TooEarly" : d.close.final_ ? "AlreadyFinal" : undefined;
    if (name === "settleMarkets") e ??= d.close.final_ ? undefined : "NotFinal";
    if (name === "sweep")
      e ??= !m.live
        ? "AlreadySwept"
        : m.state === 0
          ? "NotFinal"
          : m.state === 1 && m.fees > 0n
            ? "FeesFirst"
            : undefined;
    if (name === "processQueue") e ??= live().length ? "MarketsTrading" : undefined;
    return e ? refusal(e) : undefined;
  };
  const apply = c.apply.bind(c);
  c.apply = (call: string, args: any[], to: Address) => {
    const cost = ((perStock === 1 ? GAS_OF_ONE : GAS)[call] ?? 66_000n) * c.baseFee;
    c.balance -= cost;
    pool.paidGas += cost;
    const m: any = c.marketAt(to);
    switch (call) {
      case "settleClose":
      case "voidExpired": {
        const out = apply(call, args, to);
        for (const d of slots(String(args[0]), Number(args[1]))) d.close = c.dayAt(args).close;
        if (call === "settleClose") pool.bounty += 1_000_000n;
        return out;
      }
      case "settleMarkets":
        for (const d of slots(String(args[0]), Number(args[1]))) {
          d.state = d.tie || d.close.dayVoid ? 2 : 1;
          d.fees = d.traded && d.state === 1 ? 1_000_000n : 0n;
        }
        return [];
      case "distribute":
        (c.marketAt(args[0]) as any).fees = 0n;
        pool.treasury += 100_000n;
        return [];
      case "claimTreasury":
        pool.treasury = 0n;
        return [];
      case "claimBounty":
        pool.bounty = 0n;
        return [];
      case "sweep":
        m.live = false;
        if (m.traded) pool.nav -= c.lossPerMarket ?? 0;
        if (!live().length) pool.opened = ts(c);
        return [];
    }
    return apply(call, args, to);
  };
  return c;
}

export const NY = (t: number) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/New_York",
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(t * 1_000));

export type Run = {
  from: number;
  to: number;
  tokens?: Address[];
  env?: Record<string, string>;
  nav?: number;
  size?: Size;
  /** The contracts were deployed this many days before the start. */
  history?: number;
  /** Before the keeper starts. */
  before?: (c: any) => void;
  /** What the pool loses on a traded market when it is swept, in USDC. */
  loss?: number;
  /** When the feed last wrote, at time t. */
  feed?: (t: number) => number;
  each?: (c: any, t: number) => void | Promise<void>;
  urls?: (c: any) => Record<string, string>;
  /** Which markets end in the tie zone. */
  ties?: (dayId: number, stock: number, slot: number) => boolean;
  restartAt?: number[];
};

export async function runWeek(o: Run) {
  const tokens = o.tokens ?? STOCKS;
  const c = weekChain(tokens, o.from, o.nav ?? 5_000, o.history, o.size);
  o.before?.(c);
  c.lossPerMarket = o.loss ?? 0;
  const stockOf = (a: string) => tokens.findIndex((t) => t.toLowerCase() === a.toLowerCase());
  const lines: any[] = [];
  const log = jsonLogger((l) => lines.push({ at: ts(c), ...JSON.parse(l) }), "debug");
  const alerts = createAlerts({ log, clock: () => ts(c) });
  const env = {
    RPC_URL: c.url,
    RPC_URL_SECONDARY: c.secondaryUrl,
    KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    FACTORY_ADDRESS: FACTORY,
    START_BLOCK: "1",
    MAX_FEE_GWEI: "1",
    TOKENS: (o.tokens ?? STOCKS).join(","),
    ...(o.urls?.(c) ?? {}),
    ...(o.env ?? {}),
  };
  const make = (): Promise<Keeper> =>
    createKeeper(
      loadConfig(env, () => {}),
      { log, alerts, now: () => ts(c) * 1_000 },
    );
  c.round = o.feed ? o.feed(o.from) : o.from - 100;
  let k = await make();
  let fails = 0;
  let trades = 0;
  let ticks = 0;
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % n;
  };
  const indexer = new Map<string, number>();
  const fromIndexer: { at: number; key: string; severity: string }[] = [];
  const restarts = [...(o.restartAt ?? [])];
  const listedAt: Record<string, string> = {};
  const first = Math.floor(o.from / 86_400) - 5;
  const sessions: any[] = Array.from({ length: 30 }, (_, i) => sessionOf(first + i)).filter(
    Boolean,
  );

  for (let t = o.from; t <= o.to; ) {
    c.now = t - CLOSE;
    // The feed writes on. While a day is not settled, the stub's only round stays the one before its bell.
    const bell = sessions.find(
      (s) =>
        t >= s.closeTs &&
        t <= s.closeTs + 7_200 &&
        [...c.days.values()].some((d: any) => d.dayId === s.dayId && !d.close.final_),
    );
    c.round = bell ? bell.closeTs - 60 : o.feed ? o.feed(t) : t - 100;
    // Somebody trades in several markets, from half a minute after the listing until the last tick before 9:30.
    for (const d of c.days.values() as Iterable<any>) {
      if (o.ties) d.tie = o.ties(d.dayId, stockOf(d.token), d.slot);
      if (t >= sessionOf(d.dayId).openTs || t < d.listedAt + 30 || rnd(12) !== 0) continue;
      c.trade(addr(0xbb00 + rnd(60)), d);
      trades++;
    }
    if (restarts.length && t >= restarts[0]!) {
      restarts.shift();
      k = await make();
    }
    await o.each?.(c, t);
    try {
      ticks++;
      await k.tick();
      fails = 0;
    } catch (e) {
      lines.push({ at: t, msg: "tick failed", error: String(e).slice(0, 200) });
      if (++fails >= 3) alerts.raise("tickFailed", null, "keeper ticks failing", {});
    }
    k.watch();
    for (const s of sessions)
      for (const x of tokens)
        if (c.days.has(`${x.toLowerCase()}:${s.dayId}`))
          listedAt[`${nameOf(x)} ${s.iso}`] ??= NY(t);
    // The indexer's own check of the next listing, with its real rule.
    const rows = sessions
      .filter((s) => s.closeTs > t && s.openTs <= t + 12 * HOUR)
      .flatMap((s) =>
        tokens.map((token) => ({
          token,
          ticker: nameOf(token)!,
          dayId: s.dayId,
          openTs: s.openTs,
          closeTs: s.closeTs,
          prevCloseTs: sessions[sessions.indexOf(s) - 1]?.closeTs ?? 0,
          earlyClose: s.early,
          skipped: false,
          listed: c.days.has(`${token.toLowerCase()}:${s.dayId}`),
          since: c.since,
        })),
      );
    for (const f of unlistedSessions(rows, false, t)) {
      const last = indexer.get(f.key);
      if (last !== undefined && t - last < HOUR) continue;
      indexer.set(f.key, t);
      const { severity } = (ALERT_CODES as any)[f.code];
      fromIndexer.push({ at: t, key: `${f.key} (indexer)`, severity });
    }
    const near = sessions.some(
      (s) =>
        (t >= s.closeTs + 285 && t < s.closeTs + 1_200) ||
        Math.abs(t - s.openTs) < 40 ||
        Math.abs(t - s.openTs + HOUR) < 40,
    );
    const next = sessions
      .flatMap((s) => [s.closeTs, s.closeTs + 285, s.openTs - 40, s.openTs - HOUR - 40])
      .filter((x) => x > t)
      .sort((a, b) => a - b)[0];
    t = near ? t + 10 : Math.min(t + 300, next ?? t + 300);
  }

  const nice = (key: string) =>
    key
      .replace(/0x[0-9a-fA-F]{40}/g, (a) => nameOf(a) ?? "<market>")
      .replace(/:(20\d{3})\b/g, (_, d) => `:${calendar.isoOf(Number(d))}`);
  const by = new Map<string, { severity: string; n: number; from: number; to: number }>();
  const fired = lines
    .filter((l) => l.alert && l.severity)
    .map((l) => ({ at: l.at, key: l.alert as string, severity: l.severity as string }));
  for (const p of [...fired, ...fromIndexer]) {
    const key = nice(p.key);
    const b = by.get(key) ?? { severity: p.severity, n: 0, from: p.at, to: p.at };
    b.n++;
    b.from = Math.min(b.from, p.at);
    b.to = Math.max(b.to, p.at);
    by.set(key, b);
  }
  const calls: Record<string, number> = {};
  for (const x of c.sent) calls[x.call] = (calls[x.call] ?? 0) + 1;
  c.stop();
  return {
    ticks,
    trades,
    calls,
    listedAt,
    ethSpent: Number(c.pool.paidGas) / 1e18,
    nav: Math.round(c.pool.nav),
    failedTicks: lines.filter((l) => l.msg === "tick failed").length,
    failed: [...new Set(lines.filter((l) => l.msg === "tick failed").map((l) => l.error))].slice(
      0,
      3,
    ),
    notSwept: [...c.days.values()]
      .filter((d: any) => d.live)
      .map((d: any) => `${nameOf(d.token)} ${calendar.isoOf(d.dayId)} ${d.slot}`),
    unpaidClaims: [...c.days.values()]
      .filter((d: any) => d.state !== 0)
      .reduce((n: number, d: any) => n + d.claimable.size, 0),
    earlyCloseLines: lines.filter((l) => /early close/.test(l.msg ?? "")).map((l) => NY(l.at)),
    alerts: [...by].map(
      ([key, b]) =>
        `${b.severity.padEnd(8)} ${String(b.n).padStart(3)}x  ${key}  ${NY(b.from)}${b.n > 1 ? ` … ${NY(b.to)}` : ""}`,
    ),
    lines,
  };
}
