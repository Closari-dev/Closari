// The calls of the launch that a multisig signs, and the files that Safe's Transaction Builder opens (M8 spec §8.3).
// make-batch.ts is the command: it reads the chain, tries each batch on a copy of it and writes the files.
import {
  calendar,
  chain,
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iUSDGAbi,
  type leftOut,
  marketFactoryAbi,
  poolMath,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  stockViewsAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type AbiFunction,
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  getAbiItem,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  isHash,
  keccak256,
  parseUnits,
  stringToHex,
  zeroHash,
} from "viem";
import { CHAIN_ID } from "./chain.ts";
import { type ChainAsset, type ChainConfig, differingDays } from "./chain-config.ts";
import type { Role } from "./deploy.ts";
import { capProblem, closedNotice, stakesOf } from "./deposit-cap.ts";
import { type CompleteManifest, PINNED } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import { dayBudgets } from "./pool.ts";
import type { Addresses } from "./predict.ts";
import { reasonHash, reasonProblem } from "./void.ts";
import { amount, inWords, type Known, proposalId, type Transaction, usdc } from "./words.ts";

/** ERC-7821 with an optional second part, which holds a predecessor and a salt (solady's Timelock). */
export const MODE: Hex = "0x0100000000007821000100000000000000000000000000000000000000000000";

const PLAIN = [
  "setup",
  "final-delay",
  "full-fee",
  "test-deposit",
  "test-withdrawal",
  "fund",
  "book",
  "bounties",
  "pause",
  "resume",
] as const;
export type Budgets = "canary" | "launch";
/** `token`: a former view of the stock, when the day is for that one. */
export type KnownDay = leftOut.LeftOutDay & { token?: Address };
export type Kind =
  | { name: (typeof PLAIN)[number] | "tiers" }
  /** `correct` puts every setting that differs back to the manifest's, `budgets` only the stocks'. */
  | { name: "budgets" | "correct"; budgets: Budgets }
  | { name: "cancel"; id: Hex; by: "guardian" | "owner" }
  | { name: "top-up"; amount: bigint }
  /**
   * `deposit-cap` opens the pool for everybody, by the owner and the timelock; the guardian closes it at once.
   * `withFinalDelay`: the same proposal ends the launch delay, so that nobody else's money is ever in the pool without it.
   */
  | { name: "deposit-cap"; cap: bigint; withFinalDelay?: true }
  /** New views read Coinbase's registry of contracts/config/chain.8453.json. The ones that are there keep theirs. */
  | { name: "registry" }
  /** `cancel`: the waiting proposals that would open the pool again. */
  | { name: "close-deposits"; cancel: readonly Hex[] }
  /** `now` is as much as the free cash pays at once, `all` everything, through the queue. */
  | { name: "withdraw"; shares: bigint | "now" | "all" }
  /** With `to`, every trading day from `day` to that one. */
  | {
      name: "skip" | "unskip";
      ticker: string;
      day: string;
      to?: string;
      /** Not for the former views that are still on the list: they go on until the owner's batch takes them off. */
      newViews?: true;
      /** The former views of these stocks and their days, looked up when the batch is made. */
      former?: readonly (readonly [Address, number])[];
    }
  /** The known days on which a stock must not be listed, from core's calendar; `days` is filled in from the chain's time. */
  | { name: "skip-next"; days: readonly KnownDay[] }
  /** The guardian's opening batch: no listing until the setup is through, and the known days are left out from the start. */
  | { name: "guardian-start"; days: readonly KnownDay[] }
  /** With `day`: every open market of that trading day. They are looked up when the batch is made. */
  | { name: "void"; markets: Address[]; reason: string; day?: string };

/** The reason of a void by the day alone: what it is there for (runbook, "The chain stood still"). */
export const HALT_REASON =
  "The chain stood still before the end of trading, so that somebody could have traded with later prices.";

/** What a batch depends on, read from the chain at one block. */
export type ChainState = {
  block: bigint;
  /** The timelock's delay. */
  delay: bigint;
  stakingIsLive: boolean;
  /** What the router's bounty fund still has for later bounties. */
  bountyFund: bigint;
  pool: {
    supply: bigint;
    navDeposit: bigint;
    navInstant: bigint;
    freeCash: bigint;
    /** The budgets that are out in open markets. */
    reserved: bigint;
    /** USDC that reached the pool by a plain transfer: in its balance, and counted nowhere. */
    unbooked: bigint;
    /** The depositor's shares, and what the queue takes from the free cash before anybody else. */
    shares: bigint;
    queued: bigint;
    /** Everybody can deposit while the pool is worth this much at most; 0 when only the treasury can. */
    cap: bigint;
  };
  /** The views that were replaced, as the record of the deploy has them. */
  formerViews?: Known["former"];
  /** The settings on the chain. Null for a step that has to work whatever they are. */
  config: ChainConfig | null;
};

/** A call that Safe's app can show with its name and arguments, when each of them is a single value. */
export type Call = Transaction & { method?: { item: AbiFunction; args: readonly unknown[] } };
const SIMPLE = /^(address|bool|bytes32|uint[0-9]+)$/;
/** A call as every step makes it. */
export function send(to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Call {
  const data = encodeFunctionData({ abi, functionName, args });
  const item = getAbiItem({ abi, name: functionName }) as AbiFunction;
  const readable = item.inputs.every(({ name, type }) => name && SIMPLE.test(type));
  return readable ? { to, data, method: { item, args } } : { to, data };
}

// ------------------------------------------------------------------------------------------------- the timelock's calls

/** The budget of each market of a stock: the manifest has one for all of them. */
export const budgetOf = (m: CompleteManifest, ticker: string, budgets: Budgets): bigint =>
  BigInt(budgets === "canary" ? m.canary.budgetAbove : (m.assets[ticker]?.budgetAbove ?? 0));

const same = (x: readonly unknown[], y: readonly unknown[]) =>
  x.length === y.length && x.every((v, i) => String(v) === String(y[i]));
const fields = (x: ChainAsset) => [
  ...[x.clFeed.toLowerCase(), x.tickPrice8, x.tieBandBps, x.volBps],
  ...[x.budgetAbove, x.budgetRange, x.listed],
];

/** `setAsset` for the manifest's stocks. With `now`, only for those that differ, and it takes others off the list. */
function assetCalls(
  m: CompleteManifest,
  a: Addresses,
  budgets: Budgets,
  now: ChainConfig | null,
): Call[] {
  const set = (token: Address, asset: ChainAsset) => {
    // The list would refuse it, but only on the chain.
    if (chain.stockOf(token)?.token.toLowerCase() === token.toLowerCase())
      throw new Error(
        `${token} is Coinbase's token: our contracts take its view (open.ts, byViews)`,
      );
    return send(a.allowList, stockTokenAllowListAbi, "setAsset", [token, asset]);
  };
  const own = Object.entries(m.assets).flatMap(([ticker, asset]) => {
    const { token, clFeed, tickPrice8, tieBandBps, volBps } = asset;
    const budget = budgetOf(m, ticker, budgets);
    const wanted = {
      ...{ clFeed, tickPrice8: Number(tickPrice8), tieBandBps, volBps },
      ...{ budgetAbove: budget, budgetRange: budget, listed: true },
    };
    const has = now?.assets.find((x) => isAddressEqual(x.token, token))?.asset;
    return has && same(fields(has), fields(wanted)) ? [] : [set(token, wanted)];
  });
  const others = (now?.assets ?? []).filter(
    ({ token, asset }) =>
      asset.listed && !Object.values(m.assets).some((x) => isAddressEqual(x.token, token)),
  );
  return [...own, ...others.map(({ token, asset }) => set(token, { ...asset, listed: false }))];
}

/** What the signers and the second step may take on top of the timelock's delay. */
export const SIGNING = 12n * 3_600n;
/** As in the factory: how far it looks for the trading day before, and when a listing comes too late. */
const [LOOKBACK, NO_LISTING_BEFORE_HALT] = [10, 3_600n];
/** From when on anybody can list a day, by the calendar on the chain; null when nobody can, now or later. */
function listableFrom(
  day: number,
  { sessions, time, paused, leftOut }: ChainConfig,
): bigint | null {
  const { openTs, closeTs } = sessions.get(day) ?? { openTs: 0n, closeTs: 0n };
  if (closeTs === 0n || paused || leftOut.has(day) || time + NO_LISTING_BEFORE_HALT >= openTs)
    return null;
  for (let back = 1; back <= LOOKBACK; back++) {
    const before = sessions.get(day - back);
    if (before && before.closeTs !== 0n) return before.closeTs;
  }
  return 0n;
}

/**
 * The days that differ from the manifest's. A day with markets can never be changed, and one such day makes a whole proposal
 * fail (audit of 2026-12-23, L4). So a day that anybody could list before the proposal is executed is `near`: it needs the
 * guardian first.
 */
export function calendarPlan(m: CompleteManifest, now: ChainConfig, delay: bigint) {
  const plan = {
    change: [] as number[],
    near: [] as { day: number; from: bigint }[],
    locked: [] as number[],
    /** The moment at which a day of `change` can be listed; null when none can. */
    before: null as bigint | null,
  };
  for (const day of differingDays(m, now.sessions).keys()) {
    const from = listableFrom(day, now);
    if (now.locked.has(day)) plan.locked.push(day);
    else if (from !== null && from <= now.time + delay + SIGNING) plan.near.push({ day, from });
    else {
      plan.change.push(day);
      if (from !== null && (plan.before === null || from < plan.before)) plan.before = from;
    }
  }
  return plan;
}

const utc = (ts: bigint) => `${new Date(Number(ts) * 1_000).toISOString().slice(0, 16)} UTC`;
/** What the calendar's part of a correction leaves out, and what it depends on. */
function calendarNotes(
  { change, near, locked, before }: ReturnType<typeof calendarPlan>,
  now: ChainConfig,
): string[] {
  const isos = (days: number[]) => days.map(calendar.isoOf).join(", ");
  const held = change.filter((day) => now.leftOut.has(day));
  return [
    ...(locked.length
      ? [
          `CANNOT BE CHANGED: ${isos(locked)}. This day has markets already, and they keep its times. If they cannot settle that way: --void, before trading ends.`,
        ]
      : []),
    ...near.map(
      ({ day, from }) =>
        `LEFT OUT: ${calendar.isoOf(day)}. Anybody can list it ${from <= now.time ? "now" : `from ${utc(from)} on`}, before this proposal is sure to be executed, and then the proposal would fail. ` +
        `The guardian comes first: --skip all ${calendar.isoOf(day)}, or --pause. Once that is executed, run this command again.`,
    ),
    ...(change.length && now.paused
      ? ["Listing has to stay paused until the calendar's proposal is executed."]
      : []),
    ...(held.length && !now.paused
      ? [`${isos(held)} has to stay left out until the calendar's proposal is executed.`]
      : []),
    ...(before === null
      ? []
      : [
          `The calendar's proposal has to be executed before ${utc(before)}. From then on one of its days can be listed, and then it fails.`,
        ]),
  ];
}

/** `setSessions` for the manifest's days: all of them, or only `days`. */
function calendarCalls(
  m: CompleteManifest,
  a: Addresses,
  now: ChainConfig | null,
  only?: readonly number[],
): Call[] {
  const days = [...differingDays(m, now?.sessions ?? null)].filter(
    ([day]) => !only || only.includes(day),
  );
  if (days.length === 0) return [];
  return [
    send(a.calendar, exchangeCalendarAbi, "setSessions", [
      days.map(([day]) => day),
      days.map(([, times]) => times),
    ]),
  ];
}

function tiersCall(m: CompleteManifest, a: Addresses): Call {
  if (!m.staking.tiers) throw new Error("staking.tiers is null: put the tiers in the manifest");
  return send(a.staking, clsrStakingAbi, "setTiers", [m.staking.tiers.map(BigInt)]);
}
const capCall = (a: Addresses, cap: bigint) => send(a.pool, housePoolAbi, "setDepositCap", [cap]);
const delayCall = (a: Addresses, seconds: number) =>
  send(a.timelock, timelock.timelockAbi, "setMinDelay", [BigInt(seconds)]);

/** Every setting of the manifest but the delay and the calendar. With `now`, only those that differ from the chain. */
function settings(
  m: CompleteManifest,
  a: Addresses,
  budgets: Budgets,
  stakingIsLive: boolean,
  now: ChainConfig | null,
): Call[] {
  const { strikeBps, edgeBps } = m.template;
  const { maxBudgetBps, maxReservedBps, exitFeeBps } = m.pool.limits;
  const limits = [maxBudgetBps, maxReservedBps, exitFeeBps];
  const fees = [m.fees.launchPeriod.baseFeeBps, m.fees.rampMaxBps];
  const bounties = [BigInt(m.bounties.close), BigInt(m.bounties.batch)];
  const listing = [BigInt(m.bounties.listing)];
  const call = (
    has: readonly unknown[] | undefined,
    wanted: readonly unknown[],
    make: () => Call,
  ) => (has && same(has, wanted) ? [] : [make()]);
  const template = now && [...now.strikeBps, "|", ...now.edgeBps];
  return [
    ...assetCalls(m, a, budgets, now),
    ...call(template ?? undefined, [...strikeBps, "|", ...edgeBps], () =>
      send(a.factory, marketFactoryAbi, "setTemplate", [strikeBps, edgeBps]),
    ),
    ...call(now?.fees, fees, () => send(a.factory, marketFactoryAbi, "setFees", fees)),
    ...call(now?.bounties, bounties, () =>
      send(a.oracle, settlementOracleAbi, "setBounties", bounties),
    ),
    ...(stakingIsLive && m.staking.tiers
      ? call(now?.tiers ?? undefined, m.staking.tiers, () => tiersCall(m, a))
      : []),
    ...call(now?.limits, limits, () => send(a.pool, housePoolAbi, "setLimits", limits)),
    ...call((now && [now.listingBounty]) || undefined, listing, () =>
      send(a.factory, marketFactoryAbi, "setListingBounty", listing),
    ),
  ];
}

/**
 * The proposals of a step, each with the calls that the timelock makes. The setup's last call gives it its delay: whatever
 * follows has to wait. A correction has one proposal for the calendar and one for everything else, so that neither can make
 * the other one fail.
 */
export function timelockCalls(
  kind: Kind,
  m: CompleteManifest,
  a: Addresses,
  {
    stakingIsLive,
    config,
    delay,
    pool: { cap },
  }: Pick<ChainState, "stakingIsLive" | "config" | "delay"> & {
    pool: Pick<ChainState["pool"], "cap">;
  },
): Call[][] {
  const wantedCap = BigInt(m.pool.depositCap);
  const isFinal = delay === BigInt(m.timelock.delaySeconds);
  const toFinal = isFinal ? [] : [delayCall(a, m.timelock.delaySeconds)];
  switch (kind.name) {
    case "setup":
      return [
        [
          ...calendarCalls(m, a, null),
          ...settings(m, a, "canary", stakingIsLive, null),
          delayCall(a, m.timelock.launchDelaySeconds),
        ],
      ];
    case "final-delay":
      return [toFinal];
    case "full-fee": {
      const fees = [m.fees.baseFeeBps, m.fees.rampMaxBps];
      return [
        config && same(config.fees, fees)
          ? []
          : [send(a.factory, marketFactoryAbi, "setFees", fees)],
      ];
    }
    case "tiers":
      if (!stakingIsLive) throw new Error("staking is not live: a call to it would do nothing");
      return [[tiersCall(m, a)]];
    case "budgets":
      return [assetCalls(m, a, kind.budgets, config)];
    case "registry":
      return [[send(a.stockViews, stockViewsAbi, "setRegistry", [PINNED.oracleRegistry.address])]];
    case "deposit-cap":
      return [
        cap === kind.cap ? [] : [capCall(a, kind.cap), ...(kind.withFinalDelay ? toFinal : [])],
      ];
    case "correct": {
      const only = config ? calendarPlan(m, config, delay).change : undefined;
      return [
        calendarCalls(m, a, config, only),
        [
          ...settings(m, a, kind.budgets, stakingIsLive, config),
          // Closed is no fault: opening it is a step of its own, and the guardian may have closed it for a reason.
          ...(capProblem(cap, wantedCap) ? [capCall(a, wantedCap)] : []),
        ],
      ];
    }
    default:
      return [];
  }
}

const BATCH = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
  { type: "bytes" },
] as const;
/**
 * What the timelock takes and names: the calls, no predecessor, and a salt. The timelock never takes the same proposal
 * twice, so the salt has the manifest, the step and the block at which it was made.
 */
export function proposal(calls: readonly Transaction[], name: string, manifestHash: Hex, at = 0n) {
  const salt = keccak256(stringToHex(`closari:${name}:${manifestHash}:${at}`));
  const executionData = encodeAbiParameters(BATCH, [
    calls.map(({ to, data }) => ({ to, value: 0n, data })),
    encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [zeroHash, salt]),
  ]);
  return { executionData, id: proposalId(MODE, executionData) };
}

// --------------------------------------------------------------------------------------------------- the pool's money

/** The opening deposit that is only a test, and the part of it that comes back (M9 H12). */
export const TEST_DEPOSIT = 10_000_000n;
export const TEST_SHARES = 5_000_000n;
/** HousePool: the least that a request for the queue is worth. */
export const MIN_REQUEST = 10_000_000n;
/** HousePool.MIN_SHARES_TO_BOOK. With fewer shares the dead ones would own a real part of what is booked. */
export const MIN_SHARES = 1_000_000n;
const almost = (x: bigint) => (x * 99n) / 100n;

/**
 * `deposit`, and the least number of shares it must give, by core's rule: exact for the opening one, and later the larger of
 * the number with which it costs at most 1% at the price for withdrawals, and 99.9% of the shares that it would give now.
 * Trades in open markets push the price of a deposit up and leave the one for withdrawals (fresh review, H-1). So no file is
 * written while the two are more than 1% apart.
 */
function deposit(a: Addresses, depositor: Address, assets: bigint, { pool }: ChainState): Call[] {
  const { supply, navDeposit, navInstant } = pool;
  if (supply > 0n && navDeposit === 0n)
    throw new Error("the pool has shares and no value: it takes no deposit");
  const quote = poolMath.depositQuote({ totalSupply: supply, navDeposit, navInstant }, assets);
  if (supply > 0n && ((navDeposit - navInstant) * 100n > navDeposit || !quote.fair))
    throw new Error(
      `open trades have pushed the price of a deposit: the pool is worth ${usdc(navDeposit)} for a deposit and ${usdc(navInstant)} for a withdrawal, more than 1% apart. Make the file between the evening's last sweep and the first trade`,
    );
  return [
    send(PINNED.usdg.address, iUSDGAbi, "approve", [a.pool, assets]),
    send(a.pool, housePoolAbi, "deposit", [assets, depositor, quote.minShares]),
  ];
}

/** Shares back for cash, at once. The 1,000,000 shares that stay keep nobody's shares small. */
function withdraw(
  a: Addresses,
  depositor: Address,
  shares: bigint,
  { pool }: ChainState,
): Pick<Batch, "transactions" | "notes"> {
  if (pool.supply - shares < MIN_SHARES)
    throw new Error(
      `the withdrawal would leave fewer than ${MIN_SHARES} shares, about 1 USDC, in the pool. The 1,000 shares that belong ` +
        "to nobody would then take a real part of what comes in later. To leave completely, use --withdraw all",
    );
  if (pool.shares < shares)
    throw new Error(`the depositor has ${amount(pool.shares)} shares, not ${amount(shares)}`);
  const value = (shares * pool.navInstant) / pool.supply;
  const free = pool.freeCash > pool.queued ? pool.freeCash - pool.queued : 0n;
  if (value > free)
    throw new Error(
      `the shares are worth ${usdc(value)}, and only ${usdc(free)} are free: the rest is in open markets until they are ` +
        "swept. Take fewer shares, wait, or use --withdraw all",
    );
  return {
    transactions: [
      send(a.pool, housePoolAbi, "withdrawInstant", [shares, depositor, almost(value)]),
    ],
    notes: [`At today's value that is ${usdc(value)}, less the exit fee.`],
  };
}

/** Booked money belongs to all shares. */
function bookedForOthers(pool: ChainState["pool"]): string[] {
  const { others } = stakesOf(pool);
  if (others === 0n) return [];
  const part = (pool.unbooked * others) / pool.navInstant;
  return [
    `${usdc(part)} OF THEM GO TO OTHERS FOR GOOD, who hold ${usdc(others)} of the pool. Has somebody come in since the transfer? Then think first: the pool's deposits stand on the chain.`,
  ];
}

/** What a full exit of the team means for everybody else in the pool. */
function othersStay(pool: ChainState["pool"]): string[] {
  const { others } = stakesOf(pool);
  return [
    ...(pool.cap > 0n
      ? [
          "DEPOSITS ARE OPEN: --close-deposits first, or somebody puts money into a pool that the team is leaving.",
        ]
      : []),
    ...(others > 0n
      ? [
          `OTHERS STAY BEHIND with ${usdc(others)}, and carry every later loss alone. Leave listing paused, and say on the site that the team takes its money out before this is signed. They can take theirs out as before.`,
        ]
      : []),
  ];
}

/** As many shares as can be paid at once: what the free cash covers, and never the 1,000,000 that stay. */
function sharesNow({ pool }: ChainState): bigint {
  const free = pool.freeCash > pool.queued ? pool.freeCash - pool.queued : 0n;
  const covered = pool.navInstant === 0n ? 0n : (free * pool.supply) / pool.navInstant;
  const shares = [pool.shares, pool.supply - MIN_SHARES, covered].reduce(smaller);
  if (shares <= 0n)
    throw new Error(
      "nothing can be paid at once: the cash is in open markets or belongs to the queue. Use --withdraw all, or wait for the sweeps",
    );
  return shares;
}
const smaller = (x: bigint, y: bigint): bigint => (x > y ? y : x);

function poolBatch(
  kind: Kind,
  m: CompleteManifest,
  a: Addresses,
  chain: ChainState,
): Pick<Batch, "from" | "transactions" | "notes"> | null {
  const depositor = depositorOf(m);
  const role = (Object.keys(m.multisigs) as Role[]).find((r) =>
    isAddressEqual(m.multisigs[r].address, depositor),
  );
  if (!role) throw new Error("the pool's depositor is none of the manifest's multisigs");
  const from = { role, address: depositor };
  const { pool } = chain;
  const into = (assets: bigint) => ({
    from,
    transactions: deposit(a, depositor, assets, chain),
    notes: [
      ...(kind.name === "top-up"
        ? [
            "MAKE, SIGN AND EXECUTE IT IN ONE EVENING: after the last sweep and before the first trade. A file from an earlier evening is not signed: make it anew.",
          ]
        : []),
      "Never send USDC to the pool with a plain transfer: only a deposit counts. If it happened: a deposit, then --book.",
    ],
  });
  switch (kind.name) {
    case "test-deposit":
      return into(TEST_DEPOSIT);
    case "test-withdrawal":
      if (pool.supply === 0n) throw new Error("the pool has no test deposit yet");
      return { from, ...withdraw(a, depositor, TEST_SHARES, chain) };
    case "withdraw":
      if (kind.shares !== "all") {
        const shares = kind.shares === "now" ? sharesNow(chain) : kind.shares;
        const { transactions, notes } = withdraw(a, depositor, shares, chain);
        const after =
          "Run launch:pool afterwards: it says whether the next day can still be listed.";
        return { from, transactions, notes: [...notes, after] };
      }
      if (pool.shares === 0n) throw new Error("the depositor has no shares");
      if ((pool.shares * pool.navInstant) / pool.supply < MIN_REQUEST)
        throw new Error(
          `the queue takes no request that is worth less than ${usdc(MIN_REQUEST)}: use --withdraw now, or --withdraw <shares>`,
        );
      return {
        from,
        transactions: [send(a.pool, housePoolAbi, "requestWithdraw", [pool.shares, depositor])],
        notes: [
          "This is final: it cannot be taken back, and no new day is funded until it is paid.",
          `Everything goes through the queue: an instant exit pays only from free cash, ${usdc(pool.freeCash)} now, and may not empty the pool. For that part, --withdraw now comes before this one. Make this file only after that one was executed: it names the number of shares, and fails when they are fewer.`,
          "It is paid without an exit fee once no traded market is open, after the next traded sweep or 24 hours. The keeper sends that, and anybody can: HousePool.processQueue.",
          "Pause the listing before it (--pause), or new markets take the cash again.",
          ...othersStay(pool),
        ],
      };
    case "fund": {
      if (pool.reserved > 0n)
        throw new Error(
          "markets are open, so the opening is over: launch:pool says whether the pool needs money, and --top-up adds it",
        );
      // Other people's money is no part of what the team puts in.
      const { team } = stakesOf(pool);
      const rest = BigInt(m.pool.openingAmount) - team;
      if (rest <= 0n)
        throw new Error(
          `the team's part of the pool is worth ${usdc(team)} already: use --top-up for more than the opening amount`,
        );
      return into(rest);
    }
    case "top-up":
      return into(kind.amount);
    case "book":
      if (pool.unbooked <= 0n)
        throw new Error("the pool has nothing to book: all its USDC is counted");
      if (pool.supply < MIN_SHARES)
        throw new Error(
          `the pool has fewer than ${MIN_SHARES} shares, and nobody's shares would take a part of the money for good. ` +
            "Make a normal deposit, then book",
        );
      if (pool.cap > 0n)
        throw new Error(
          `deposits are open, and everybody can see the ${usdc(pool.unbooked)}: whoever deposits before they are booked takes a part of them. ` +
            "--close-deposits first, then this again",
        );
      return {
        from,
        transactions: [send(a.pool, housePoolAbi, "bookTransfer", [])],
        notes: [`${usdc(pool.unbooked)} are booked.`, ...bookedForOthers(pool)],
      };
    case "bounties": {
      const rest = BigInt(m.pool.bountyFund) - chain.bountyFund;
      if (rest <= 0n)
        throw new Error(
          `the bounty fund has ${usdc(chain.bountyFund)}, all that the manifest says. More could not be taken out again`,
        );
      return {
        from: { role: "treasury", address: m.multisigs.treasury.address },
        transactions: [
          send(PINNED.usdg.address, iUSDGAbi, "approve", [a.router, rest]),
          send(a.router, feeRouterAbi, "fundBounty", [rest]),
        ],
        notes: [`The fund then has ${usdc(BigInt(m.pool.bountyFund))}.`],
      };
    }
    default:
      return null;
  }
}

// ----------------------------------------------------------------------------------------------------------- a batch

/** One multisig's transaction, and what anybody can send once `wait` seconds have passed. */
export type Batch = {
  name: string;
  from: { role: Role; address: Address };
  transactions: Call[];
  wait: bigint;
  /** One call for each proposal. */
  later: Call[];
  /** The proposals in the timelock. */
  ids: Hex[];
  /** What it does, as launch:read says it from the file. */
  words: string[];
  /** What the file does not show. */
  notes: string[];
};

/** So many days of every stock fit into one transaction many times over. */
const MOST_DAYS = 100;
/** The days of a skip. One day may be missing in this repository's calendar: it can still be in the chain's. */
export function daysOf({ day, to }: { day: string; to?: string }): number[] {
  if (to !== undefined) {
    const days = calendar.sessionsBetween(day, to).map(({ dayId }) => dayId);
    if (days.length === 0) throw new Error(`there is no trading day from ${day} to ${to}`);
    if (days.length > MOST_DAYS)
      throw new Error(`${days.length} trading days are too many at once: at most ${MOST_DAYS}`);
    return days;
  }
  const id = calendar.dayIdOf(day);
  const weekday = new Date(id * 86_400_000).getUTCDay();
  if (calendar.isoOf(id) !== day || weekday === 0 || weekday === 6)
    throw new Error(`${day} is no trading day`);
  return [id];
}

function guardianCalls(kind: Kind, m: CompleteManifest, a: Addresses): Call[] | null {
  const factory = (name: string, args: readonly unknown[]) =>
    send(a.factory, marketFactoryAbi, name, args);
  switch (kind.name) {
    case "close-deposits":
      return [
        send(a.pool, housePoolAbi, "closeDeposits", []),
        ...kind.cancel.map((id) => send(a.timelock, timelock.timelockAbi, "cancel", [id])),
      ];
    case "pause":
    case "resume":
      return [factory("setListingPaused", [kind.name === "pause"])];
    case "void":
      return kind.markets.map((market) =>
        factory("guardianVoid", [market, reasonHash(kind.reason)]),
      );
    case "skip":
    case "unskip": {
      const all = Object.entries(m.assets);
      const stocks = kind.ticker === "all" ? all : all.filter(([ticker]) => ticker === kind.ticker);
      if (stocks.length === 0) throw new Error(`${kind.ticker} is not in the manifest`);
      const days = daysOf(kind);
      const own = stocks.flatMap(([, { token }]) => days.map((day) => [token, day] as const));
      const pairs = [...own, ...(kind.former ?? [])];
      return [
        factory("setSkip", [
          pairs.map(([token]) => token),
          pairs.map(([, day]) => day),
          kind.name === "skip",
        ]),
      ];
    }
    case "guardian-start":
    case "skip-next": {
      const isStart = kind.name === "guardian-start";
      const pause = isStart ? [factory("setListingPaused", [true])] : [];
      if (kind.days.length === 0) {
        if (isStart) return pause;
        throw new Error("there is no day to leave out");
      }
      const tokens = kind.days.map(({ ticker, token }) => token ?? m.assets[ticker]?.token);
      const dayIds = kind.days.map(({ day }) => calendar.dayIdOf(day));
      return [...pause, factory("setSkip", [tokens, dayIds, true])];
    }
    default:
      return null;
  }
}

/** The keeper lists a day as soon as the one before it is over: a skip that is executed later changes nothing. */
function guardianNotes(kind: Kind): string[] {
  if (kind.name === "close-deposits")
    return [
      "Whoever has shares keeps them and can take the money out as before. Opening deposits again takes the owner and the timelock: --deposit-cap.",
    ];
  if (kind.name === "unskip")
    return [
      "The day was left out for a reason. Make sure that the reason is gone: whoever foresees a void trades on it, against the pool and against other traders.",
      'After a dividend or a split: only when the token shows its new uiMultiplier (runbook, "Days to leave out").',
    ];
  const known = kind.name === "skip-next" || kind.name === "guardian-start" ? kind.days : [];
  const [next] = known;
  if (kind.name !== "skip" && !next) return [];
  const day = calendar.dayIdOf(kind.name === "skip" ? kind.day : (next?.day ?? ""));
  const before = calendar.sessionsBetween(calendar.isoOf(day - 10), calendar.isoOf(day - 1)).at(-1);
  if (!before) return [];
  const utc = new Date(before.closeTs * 1_000).toISOString().slice(11, 16);
  const lines = known.map(
    ({ ticker, day, reason, source, lookedUp }) =>
      `${ticker} ${day}: ${reason}. Looked up on ${lookedUp}: ${source}`,
  );
  return [
    ...new Set(lines),
    `It has to be executed before the bell on ${before.iso}, ${before.early ? "13:00" : "16:00"} ET (${utc} UTC): the keeper lists the day right after it. If that is too close, --pause first.`,
  ];
}

/** What a day costs at most once this step is done, beside the opening amount: a wrong number of zeros shows. */
function dayNote(kind: Kind, m: CompleteManifest, config: ChainConfig | null): string {
  const budgets = "budgets" in kind ? kind.budgets : "canary";
  const template =
    kind.name === "budgets" && config
      ? { strikeBps: config.strikeBps, edgeBps: config.edgeBps }
      : m.template;
  const stocks = Object.keys(m.assets).map((ticker) => {
    const budget = budgetOf(m, ticker, budgets);
    return { budgetAbove: budget, budgetRange: budget };
  });
  const day = dayBudgets(template, stocks);
  const cost = day.reduce((sum, budget) => sum + budget, 0n);
  const opening = BigInt(m.pool.openingAmount);
  return (
    `CHECK THE AMOUNT: a day then has ${day.length} market${day.length === 1 ? "" : "s"} and can cost the pool ${usdc(cost)} at ` +
    `most, ${Number((cost * 1_000n) / opening) / 10}% of the opening amount of ${usdc(opening)}.`
  );
}

/** Larger budgets make a push of the price for deposits cost others more, and this pool has no limit against it. */
function raiseNote(budgets: Budgets, m: CompleteManifest, { config, pool }: ChainState): string[] {
  const raised = (config?.assets ?? []).some(
    ({ ticker, asset }) =>
      ticker in m.assets && budgetOf(m, ticker, budgets) > BigInt(asset.budgetAbove),
  );
  if (!raised) return [];
  const why =
    "Trades can push the price that a depositor pays, the further the larger the budgets are, and this contract has no limit for deposits at such a price. Larger budgets with deposits of everybody need a new contract that has one.";
  return [
    pool.cap > 0n
      ? `DO NOT SIGN THIS WHILE EVERYBODY CAN DEPOSIT: the budgets stay as they are. ${why}`
      : `AFTER THIS THE POOL STAYS CLOSED TO OTHERS: no --deposit-cap with these budgets. ${why}`,
  ];
}

export function buildBatch(
  kind: Kind,
  m: CompleteManifest,
  a: Addresses,
  manifestHash: Hex,
  chain: ChainState,
): Batch {
  const known: Known = { addresses: a, stocks: m.assets, former: chain.formerViews };
  const direct = (batch: Pick<Batch, "from" | "transactions" | "notes">): Batch => ({
    ...{ name: kind.name, wait: 0n, later: [], ids: [] },
    ...batch,
    words: inWords(batch.transactions, batch.from.address, known),
  });
  const money = poolBatch(kind, m, a, chain);
  if (money) return direct(money);
  const guardian = { role: "guardian" as const, address: m.multisigs.guardian.address };
  const owner = { role: "owner" as const, address: m.multisigs.owner.address };
  const guarding = guardianCalls(kind, m, a);
  if (guarding)
    return direct({ from: guardian, transactions: guarding, notes: guardianNotes(kind) });
  const abi = timelock.timelockAbi;
  if (kind.name === "cancel")
    return direct({
      from: kind.by === "owner" ? owner : guardian,
      transactions: [send(a.timelock, abi, "cancel", [kind.id])],
      notes: [`The ${kind.by === "owner" ? "guardian" : "owner"} multisig could do it as well.`],
    });

  if (kind.name === "deposit-cap" && kind.cap !== BigInt(m.pool.depositCap))
    throw new Error(
      `the manifest says ${usdc(BigInt(m.pool.depositCap))}: change pool.depositCap there first, so that every check knows the same cap`,
    );
  const groups = timelockCalls(kind, m, a, chain).filter((calls) => calls.length > 0);
  const { config } = chain;
  const notes = [
    ...(kind.name === "correct" && config
      ? [
          ...calendarNotes(calendarPlan(m, config, chain.delay), config),
          ...(groups.length === 0 ? closedNotice(chain.pool.cap, BigInt(m.pool.depositCap)) : []),
        ]
      : []),
    ...(kind.name === "full-fee"
      ? [
          "Markets that are listed once it is executed have this fee. Open ones keep theirs until they are settled.",
        ]
      : []),
    ...(kind.name === "deposit-cap"
      ? [
          `CHECK THE AMOUNT: everybody can then deposit until the pool is worth ${usdc(kind.cap)}. The team's part counts: the pool is worth ${usdc(chain.pool.navDeposit)} now.`,
          `${timelock.duration(chain.delay)} after it is signed anybody can execute it. If something is not right by then: --cancel, by the guardian.`,
        ]
      : []),
    ...(chain.delay !== BigInt(m.timelock.delaySeconds) &&
    (kind.name === "final-delay" || (kind.name === "deposit-cap" && kind.withFinalDelay))
      ? [
          `SETTLE EVERY CORRECTION BEFORE YOU SIGN THIS: once it is executed, each one takes ${timelock.duration(BigInt(m.timelock.delaySeconds))}, and so does the way back to a shorter delay. The guardian's steps go on working at once.`,
        ]
      : []),
    ...(groups.flat().some(({ to }) => isAddressEqual(to, a.allowList))
      ? [dayNote(kind, m, config)]
      : []),
    ...("budgets" in kind ? raiseNote(kind.budgets, m, chain) : []),
  ];
  if (groups.length === 0)
    throw new Error(["nothing changes: there is no batch to make", ...notes].join("\n"));
  // Without a delay both go into one transaction of the multisig: if a call fails, nothing is left behind, not even the
  // proposal, which anybody could execute at any later time.
  const now = kind.name === "setup";
  const made = groups.map((calls) => {
    const { executionData, id } = proposal(calls, kind.name, manifestHash, now ? 0n : chain.block);
    return {
      id,
      propose: send(a.timelock, abi, "propose", [MODE, executionData, chain.delay]),
      execute: send(a.timelock, abi, "execute", [MODE, executionData]),
    };
  });
  const executes = made.map(({ execute }) => execute);
  const transactions = [...made.map(({ propose }) => propose), ...(now ? executes : [])];
  return {
    ...direct({ from: owner, transactions, notes }),
    ...{ wait: chain.delay, later: now ? [] : executes, ids: made.map(({ id }) => id) },
  };
}

// ------------------------------------------------------------------------------------------ Safe's Transaction Builder

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
/** How the builder writes a file down for its checksum (`serializeJSONObject` in its src/lib/checksum.ts). */
function serialized(json: Json): string {
  if (Array.isArray(json)) return `[${json.map(serialized).join(",")}]`;
  if (typeof json !== "object" || json === null) return JSON.stringify(json);
  const keys = Object.keys(json).sort();
  return `{${JSON.stringify(keys)}${keys.map((k) => `${serialized(json[k] as Json)},`).join("")}}`;
}

type Method = {
  name: string;
  payable: boolean;
  inputs: { name: string; type: string; internalType: string }[];
};
export type FileCall = {
  to: Address;
  value: string;
  /** Null when the app makes the data itself, from the method and its values. */
  data: Hex | null;
  contractMethod: Method | null;
  contractInputsValues: Record<string, string> | null;
};
export type BuilderFile = {
  version: string;
  chainId: string;
  createdAt: number;
  meta: {
    name: string;
    description: string;
    txBuilderVersion: string;
    createdFromSafeAddress: Address;
    createdFromOwnerAddress: string;
    checksum: Hex;
  };
  transactions: FileCall[];
};
export function checksumOf({ meta, ...file }: BuilderFile): Hex {
  const { checksum: _, ...rest } = meta;
  return keccak256(stringToHex(serialized({ ...file, meta: { ...rest, name: null } } as Json)));
}

/** A file that the builder opens without a warning. Calls with single values show their function and their arguments. */
export function builderFile(
  title: string,
  words: readonly string[],
  from: Address,
  transactions: readonly Call[],
  createdAt: number,
): BuilderFile {
  const file: BuilderFile = {
    version: "1.0",
    chainId: String(CHAIN_ID),
    createdAt,
    meta: {
      name: title,
      description: words.join(" "),
      txBuilderVersion: "1.18.0",
      createdFromSafeAddress: getAddress(from),
      createdFromOwnerAddress: "",
      checksum: "0x",
    },
    transactions: transactions.map(({ to, data, method }) => {
      const common = { to: getAddress(to), value: "0" };
      if (!method) return { ...common, data, contractMethod: null, contractInputsValues: null };
      const inputs = method.item.inputs.map(({ name = "", type, internalType = type }) => ({
        ...{ name, type, internalType },
      }));
      return {
        ...{ ...common, data: null },
        contractMethod: { name: method.item.name, payable: false, inputs },
        contractInputsValues: Object.fromEntries(
          inputs.map(({ name, type }, i) => [
            name,
            type === "address" ? getAddress(method.args[i] as Address) : String(method.args[i]),
          ]),
        ),
      };
    }),
  };
  return { ...file, meta: { ...file.meta, checksum: checksumOf(file) } };
}

const CALLS = [{ type: "uint256" }, { type: "address" }, BATCH[0]] as const;
/**
 * A short name for exactly these calls, in this order, from this Safe on this chain. The signers compare it over another way
 * than the one on which the file came. It has 80 bits: whoever makes a file can try one variant after the other until a
 * shorter one fits.
 */
export function callsHash(safe: Address, transactions: readonly Transaction[]): string {
  const calls = transactions.map(({ to, data }) => ({ to, value: 0n, data }));
  const hash = keccak256(encodeAbiParameters(CALLS, [BigInt(CHAIN_ID), safe, calls]));
  return (hash.slice(2, 22).match(/.{4}/g) as string[]).join(" ");
}

/** How a file is written down. */
export const fileText = (file: BuilderFile): string => `${JSON.stringify(file, null, 2)}\n`;

/** The call that the app makes of an entry of a file. */
export function callOf({ to, data, contractMethod, contractInputsValues }: FileCall): Transaction {
  if (data) return { to, data };
  if (!contractMethod) throw new Error("a transaction has neither data nor a method");
  const { name, inputs } = contractMethod;
  const args = inputs.map((input) => {
    const value = contractInputsValues?.[input.name];
    if (value === undefined || !SIMPLE.test(input.type))
      throw new Error(`${name}: the value of ${input.name} cannot be read`);
    if (input.type === "bool") return value === "true";
    return input.type.startsWith("uint") ? BigInt(value) : value;
  });
  const item = { type: "function", name, inputs, outputs: [], stateMutability: "nonpayable" };
  return { to, data: encodeFunctionData({ abi: [item] as Abi, functionName: name, args }) };
}

// ------------------------------------------------------------------------------------------------------ command line

export const BATCH_USAGE = `usage: bun run launch:batch <what> [--manifest <path>]
  owner      --setup              every setting of the manifest and the launch delay, proposed and executed at once
             --budgets <canary|launch>
                                  the stocks' budgets of the launch day, or the ones after it. They are not raised while
                                  everybody can deposit: that needs a new contract, with a limit for pushed prices
             --correct <canary|launch>
                                  every setting that differs from the manifest, with these budgets
             --final-delay        the timelock's final delay
             --full-fee           the base fee after the launch period, on the day that the site has announced
             --registry           Coinbase has moved to another registry: the views that are made from then on read it
             --only tiers         the staking tiers, once staking is live
             --deposit-cap <USDC> everybody can deposit until the pool is worth this much; the manifest's pool.depositCap.
                                  With --with-final-delay the same proposal sets the timelock's final delay
  depositor  --test-deposit       10 USDC into the pool: the opening one, to see that shares arrive
             --test-withdrawal    half of it back
             --fund               the rest of the opening amount
             --top-up <USDC>      more money for the pool, in whole USDC. Make, sign and execute it in one evening, between
                                  the last sweep and the first trade
             --book               count USDC that was sent to the pool with a plain transfer
             --withdraw <shares>  money out of the pool at once, from its free cash
             --withdraw now       as much as the free cash pays at once
             --withdraw all       everything out, through the queue; this is final
  treasury   --bounties           fill the fund that pays for listing and settling
  guardian   --guardian-start     the opening one: no new markets, and every known day ahead is left out (as --skip-next)
             --pause, --resume    no new markets, or new markets again
             --close-deposits     at once, nobody but the treasury can deposit; withdrawals go on
             --cancel <id>        stop a proposal of the timelock; with --by owner the owner signs it
             --skip <ticker|all> <day>, --unskip <ticker|all> <day>
                                  a trading day that is not listed, such as 2027-03-10, or every one from a day to
                                  another, such as 2027-03-10..2027-03-31. After a move to another registry it is for a
                                  stock's former view too, while that is on the list; --new-views leaves the former one out
             --skip-next          every day that core's calendar knows ahead on which a stock must not be listed: a dividend
                                  payment, a split and its eve
             --void <market>[,<market>] --reason "<text>"
                                  end markets before their trading ends; the reason is published right after
             --void-day <day>     the same for every open market of a trading day, when the chain stood still. It needs no
                                  address, and has its reason; --reason gives another one
  anybody    --try --safe <address>
                                  two calls that change nothing, for a throwaway Safe: how signing works`;

/** Reads the command line; a text is what is wrong with it. */
export function parseBatchArgs(
  argv: readonly string[],
): { kind: Kind; manifest: string | undefined } | string {
  const kinds: Kind[] = [];
  let manifest: string | undefined;
  let reason: string | undefined;
  let by: string | undefined;
  let withFinalDelay = false;
  let newViews = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const next = () => argv[++i] ?? "";
    const plain = PLAIN.find((name) => arg === `--${name}`);
    if (plain) kinds.push({ name: plain });
    else if (arg === "--registry") kinds.push({ name: "registry" });
    else if (arg === "--manifest") {
      manifest = next();
      if (!manifest) return "--manifest needs a path";
    } else if (arg === "--budgets" || arg === "--correct") {
      const budgets = next();
      if (budgets !== "canary" && budgets !== "launch") return `${arg} takes canary or launch`;
      kinds.push({ name: arg === "--budgets" ? "budgets" : "correct", budgets });
    } else if (arg === "--only") {
      if (next() !== "tiers") return "--only takes tiers";
      kinds.push({ name: "tiers" });
    } else if (arg === "--close-deposits") kinds.push({ name: "close-deposits", cancel: [] });
    else if (arg === "--skip-next") kinds.push({ name: "skip-next", days: [] });
    else if (arg === "--guardian-start") kinds.push({ name: "guardian-start", days: [] });
    else if (arg === "--deposit-cap") {
      const cap = next();
      if (!/^[1-9][0-9]{0,7}$/.test(cap))
        return "--deposit-cap takes whole USDC, such as 10000. To close deposits: --close-deposits";
      kinds.push({ name: "deposit-cap", cap: parseUnits(cap, 6) });
    } else if (arg === "--top-up") {
      const assets = next();
      if (!/^[1-9][0-9]{0,6}$/.test(assets)) return "--top-up takes whole USDC, such as 1500";
      kinds.push({ name: "top-up", amount: parseUnits(assets, 6) });
    } else if (arg === "--withdraw") {
      const shares = next();
      const isWord = shares === "all" || shares === "now";
      if (!isWord && !/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$/.test(shares))
        return "--withdraw takes a number of pool shares, such as 1500 or 1500.25, or now, or all";
      const units = isWord ? shares : parseUnits(shares, 6);
      if (units === 0n) return "--withdraw takes more than 0 shares";
      kinds.push({ name: "withdraw", shares: units });
    } else if (arg === "--cancel") {
      const id = next();
      if (!isHash(id)) return "--cancel takes the id of a proposal, 0x and 64 digits";
      kinds.push({ name: "cancel", id: id.toLowerCase() as Hex, by: "guardian" });
    } else if (arg === "--by") by = next();
    else if (arg === "--with-final-delay") withFinalDelay = true;
    else if (arg === "--new-views") newViews = true;
    else if (arg === "--skip" || arg === "--unskip") {
      const [ticker, days] = [next(), next()];
      const [, day, to] = /^(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?$/.exec(days) ?? [];
      if (!/^(all|[A-Z][A-Z0-9.]*)$/.test(ticker) || !day)
        return `${arg} takes a ticker, or all, and a day, such as ${arg} NVDA 2027-03-10, or days, such as 2027-03-10..2027-03-31`;
      kinds.push({
        name: arg === "--skip" ? "skip" : "unskip",
        ticker,
        day,
        ...(to ? { to } : {}),
      });
    } else if (arg === "--void") {
      const markets = next().split(",");
      if (!markets.every((market) => isAddress(market)))
        return "--void takes the address of a market, or several with commas between them";
      const all = [...new Set(markets.map((market) => getAddress(market)))];
      kinds.push({ name: "void", markets: all, reason: "" });
    } else if (arg === "--void-day") {
      const day = next();
      if (!/^20\d{2}-\d{2}-\d{2}$/.test(day)) return "--void-day takes a day, such as 2027-03-10";
      kinds.push({ name: "void", markets: [], reason: "", day });
    } else if (arg === "--reason") reason = next();
    else return `unknown argument ${arg}`;
  }
  const [kind] = kinds;
  if (!kind || kinds.length !== 1) return "say what the batch is for, one thing";
  if (kind.name === "void") {
    const text = reason ?? (kind.day ? HALT_REASON : "");
    const problem = reasonProblem(text);
    if (problem) return `${problem}. Give it with --reason "<text>"`;
    kind.reason = text;
  } else if (reason !== undefined) return "--reason goes with --void";
  if (withFinalDelay) {
    if (kind.name !== "deposit-cap") return "--with-final-delay goes with --deposit-cap";
    kind.withFinalDelay = true;
  }
  if (newViews) {
    if (kind.name !== "skip" && kind.name !== "unskip")
      return "--new-views goes with --skip or --unskip";
    kind.newViews = true;
  }
  if (by !== undefined) {
    if (kind.name !== "cancel" || (by !== "owner" && by !== "guardian"))
      return "--by goes with --cancel, and takes owner or guardian";
    kind.by = by;
  }
  return { kind, manifest };
}
