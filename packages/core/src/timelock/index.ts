// What a proposal of the timelock would do, in words that its signers and the guardian's can judge. The timelock is
// solady's (contracts/script): anyone may execute a proposal once its waiting time is over.
import {
  type Abi,
  type Address,
  decodeAbiParameters,
  decodeFunctionData,
  formatEther,
  formatUnits,
  getAddress,
  type Hex,
  isAddressEqual,
  parseAbi,
  zeroAddress,
} from "viem";
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "../abi/index.ts";
import { isoOf, sessionFor, sessionsBetween } from "../calendar/nyse.ts";

/** The delay once the launch period is over. A shorter one is meant for the launch only. */
export const FINAL_DELAY_S = 172_800;

export const timelockAbi = parseAbi([
  "event Proposed(bytes32 indexed id, bytes32 mode, bytes executionData, uint256 readyTimestamp)",
  "event Executed(bytes32 indexed id, bytes32 mode, bytes executionData)",
  "event Cancelled(bytes32 indexed id)",
  "event MinDelaySet(uint256 newMinDelay)",
  "function minDelay() view returns (uint256)",
  "function readyTimestamp(bytes32 id) view returns (uint256)",
  "function operationState(bytes32 id) view returns (uint8)",
  "function propose(bytes32 mode, bytes executionData, uint256 delay) returns (bytes32 id)",
  "function execute(bytes32 mode, bytes executionData) payable",
  "function cancel(bytes32 id)",
  "function setMinDelay(uint256 newMinDelay)",
  "function setRole(address holder, uint256 role, bool active) payable",
]);
/** `operationState`'s answers. */
export const OPERATION = { unset: 0, waiting: 1, ready: 2, done: 3 } as const;

export type TimelockCall = { to: Address; value: bigint; data: Hex };

const BATCH = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
] as const;

/** The calls of a proposal's `executionData` (ERC-7821; the optional second part, a predecessor and a salt, is left
 *  out). Null when they cannot be read: that is something to look into, not a proposal without calls. */
export function callsOf(executionData: Hex): TimelockCall[] | null {
  try {
    return decodeAbiParameters(BATCH, executionData)[0].map((c) => ({ ...c }));
  } catch {
    return null;
  }
}

export type TimelockContracts = {
  timelock: Address;
  factory: Address;
  calendar: Address;
  allowList: Address;
  pool: Address;
  oracle: Address;
  router: Address;
  staking: Address;
  /** The assets in use, by token. */
  assets: ReadonlyMap<Address, { ticker: string; feed: Address }>;
};

const pct = (bps: number) => `${bps / 100}%`;
const signed = (bps: number) => `${bps > 0 ? "+" : ""}${pct(bps)}`;
const usdg = (x: bigint) => `${formatUnits(x, 6)} USDC`;
/** 1000000000 is "1,000". */
const grouped = (x: bigint): string => {
  const [whole = "0", part] = formatUnits(x, 6).split(".");
  const text = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return part ? `${text}.${part}` : text;
};
/** "1 h 30 min". */
export function duration(s: bigint): string {
  const [h, min, sec] = [s / 3_600n, (s % 3_600n) / 60n, s % 60n];
  const parts = [h && `${h} h`, min && `${min} min`, sec && `${sec} s`];
  return parts.filter(Boolean).join(" ") || "0";
}
const ROLES = [
  "to give and take the timelock's roles without a wait",
  "to make the timelock's proposals",
  "to execute the timelock's proposals",
  "to cancel the timelock's proposals",
];

type Times = { openTs: bigint; closeTs: bigint };
const ET = new Intl.DateTimeFormat("sv-SE", {
  ...{ timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" },
  ...{ hour: "2-digit", minute: "2-digit", second: "2-digit" },
});
/** "09:30 ET", with the seconds if there are any, and with the date if it is another one than `iso`. */
function clock(ts: bigint, iso: string): string {
  const [date, time = ""] = ET.format(new Date(Number(ts) * 1_000)).split(" ");
  return `${date === iso ? "" : `${date} `}${time.replace(/:00$/, "")} ET`;
}
/** What the calendar of this code has for a day; null when its tables do not reach it. */
function ownTimes(iso: string): Times | null {
  try {
    const own = sessionFor(iso);
    return own
      ? { openTs: BigInt(own.openTs), closeTs: BigInt(own.closeTs) }
      : { openTs: 0n, closeTs: 0n };
  } catch {
    return null;
  }
}
/**
 * The days of a `setSessions` whose times are not those of this code's calendar, each with both. Trading ends when the session
 * opens, so a wrong hour lets people trade with prices that others know already.
 */
export function sessionFaults(days: readonly number[], sessions: readonly Times[]): string[] {
  if (days.length !== sessions.length)
    return [`${days.length} days and ${sessions.length} sessions, which do not belong together`];
  return days.flatMap((day, i) => {
    const [iso, is] = [isoOf(day), sessions[i] as Times];
    const own = ownTimes(iso);
    if (own && own.openTs === is.openTs && own.closeTs === is.closeTs) return [];
    const has = own
      ? own.closeTs === 0n
        ? "a closed day"
        : `${clock(own.openTs, iso)} and ${clock(own.closeTs, iso)}`
      : null;
    const now =
      is.closeTs === 0n && is.openTs === 0n
        ? "closed"
        : `trading ends and the session opens at ${clock(is.openTs, iso)}, close at ${clock(is.closeTs, iso)}`;
    return [`${iso}: ${now}; the calendar ${has ? `has ${has}` : "does not reach that day"}`];
  });
}
/** So many of them stand in a sentence. launch:read names all. */
const FAULTS_SHOWN = 3;
function calendarWords([days, sessions]: [number[], Times[]]): string {
  const closed = sessions.filter((s) => s.closeTs === 0n).length;
  const [from, to] = [isoOf(Math.min(...days)), isoOf(Math.max(...days))];
  const faults = sessionFaults(days, sessions);
  const shown = faults.slice(0, FAULTS_SHOWN).join("; ");
  const more = faults.length > FAULTS_SHOWN ? `; and ${faults.length - FAULTS_SHOWN} more` : "";
  const right = faults.length
    ? `${faults.length} OF THEM NOT AS THIS CHECKOUT'S CALENDAR HAS THEM: ${shown}${more}`
    : "all as this checkout's calendar has them";
  let left = 0;
  try {
    left = sessionsBetween(from, to).filter(({ dayId }) => !days.includes(dayId)).length;
  } catch {}
  const gap = left
    ? ` ${left} trading day${left === 1 ? "" : "s"} in between ${left === 1 ? "is" : "are"} not in it.`
    : "";
  return `Trading calendar: ${days.length} days from ${from} to ${to}, ${closed} of them closed, ${right}.${gap}`;
}

type Asset = {
  clFeed: Address;
  tickPrice8: number;
  tieBandBps: number;
  volBps: number;
  budgetAbove: bigint;
  budgetRange: bigint;
  listed: boolean;
};
function asset([token, a]: [Address, Asset], c: TimelockContracts): string {
  const now = [...c.assets].find(([t]) => isAddressEqual(t, token))?.[1];
  const feed = !now
    ? `price feed ${a.clFeed}`
    : isAddressEqual(now.feed, a.clFeed)
      ? `price feed ${a.clFeed} (unchanged)`
      : `ANOTHER PRICE FEED, ${a.clFeed} instead of ${getAddress(now.feed)}`;
  return [
    `${now ? now.ticker : `A NEW ASSET, token ${token}`}: ${feed}`,
    `tie band ${pct(a.tieBandBps)}`,
    `volatility ${pct(a.volBps)}`,
    `strike step ${formatUnits(BigInt(a.tickPrice8), 8)} USD`,
    `budget per market ${usdg(a.budgetAbove)} (above) and ${usdg(a.budgetRange)} (range)`,
    a.listed ? "listed." : "not listed any more.",
  ].join(", ");
}

/** A sentence for each function that only the timelock may call. Capitals mark what weakens a protection. */
export const SENTENCES: ReadonlyMap<string, (args: never, c: TimelockContracts) => string> =
  new Map<string, (args: never, c: TimelockContracts) => string>([
    [
      "Timelock.setMinDelay",
      ([s]: [bigint]) =>
        s === 0n
          ? "THE TIMELOCK'S DELAY BECOMES 0: later changes take effect at once."
          : `The timelock's delay becomes ${duration(s)}.`,
    ],
    [
      "Timelock.setRole",
      ([who, role, active]: [Address, bigint, boolean]) => {
        const what = ROLES[Number(role)];
        return what
          ? `${who} ${active ? "gets" : "LOSES"} the right ${what}.`
          : `${who} ${active ? "gets" : "LOSES"} role ${role} of the timelock.`;
      },
    ],
    ["StockTokenAllowList.setAsset", asset],
    [
      "HousePool.setLimits",
      ([budget, reserved, exit]: number[]) =>
        `Pool limits: at most ${pct(budget as number)} of the pool for one market and ${pct(reserved as number)} for all open ones; exit fee ${pct(exit as number)}.`,
    ],
    [
      "HousePool.setDepositCap",
      ([cap]: [bigint]) =>
        cap === 0n
          ? "Only the treasury can deposit."
          : `Deposits by everybody are open while the pool is worth up to ${grouped(cap)} USDC with them.`,
    ],
    [
      "MarketFactory.setFees",
      ([base, ramp]: number[]) =>
        `Trading fee: ${pct(base as number)}, and up to ${pct(ramp as number)} more before the halt.`,
    ],
    ["MarketFactory.setListingBounty", ([x]: [bigint]) => `Bounty for listing: ${usdg(x)}.`],
    [
      "MarketFactory.setTemplate",
      ([strikes, edges]: [number[], number[]]) => {
        const list = (x: number[]) => x.map(signed).join(", ") || "none";
        const one = strikes.length === 1 && strikes[0] === 0;
        if (edges.length === 0)
          return one
            ? "Markets of a day: one strike at the reference price, and no range."
            : `Markets of a day: strikes at ${list(strikes)} of the reference price, and no range.`;
        return `Markets of a day: strikes at ${list(strikes)} and range edges at ${list(edges)} of the reference price.`;
      },
    ],
    [
      "SettlementOracle.setBounties",
      ([close, batch]: [bigint, bigint]) =>
        `Bounties: ${usdg(close)} for settling a close, ${usdg(batch)} for settling its markets.`,
    ],
    [
      "FeeRouter.setTreasury",
      ([to]: [Address]) => `The treasury's part of the fees goes to ${to}.`,
    ],
    [
      "ClsrStaking.setTiers",
      ([tiers]: [bigint[]]) => {
        const [a, b, c] = tiers.map((x) => formatEther(x));
        return `Staking tiers: ${a}, ${b} and ${c} CLSR.`;
      },
    ],
    [
      "ExchangeCalendar.setSessions",
      ([days, sessions]: [number[], Times[]]) =>
        days.length ? calendarWords([days, sessions]) : "Trading calendar: no day changes.",
    ],
  ] as [string, (args: never, c: TimelockContracts) => string][]);

/** The settings that can neither move money, nor weaken a protection, nor change what a market settles on: fees,
 *  bounties and staking tiers with hard caps in the contracts, and the strikes of the days to come. Every other call is
 *  alarming, one that nobody has classed included. */
const ROUTINE: ReadonlySet<string> = new Set([
  "MarketFactory.setFees",
  "MarketFactory.setListingBounty",
  "MarketFactory.setTemplate",
  "SettlementOracle.setBounties",
  "ClsrStaking.setTiers",
]);

export type Judged = {
  text: string;
  /** It can do harm, or nobody can judge it from here. */
  alarm: boolean;
};

/** The contract that a call goes to, and what it is asked for there; null for a function that this contract has not. */
function taken(call: TimelockCall, c: TimelockContracts) {
  const to = getAddress(isAddressEqual(call.to, zeroAddress) ? c.timelock : call.to);
  const contracts: [string, Address, Abi][] = [
    ["Timelock", c.timelock, timelockAbi],
    ["MarketFactory", c.factory, marketFactoryAbi],
    ["ExchangeCalendar", c.calendar, exchangeCalendarAbi],
    ["StockTokenAllowList", c.allowList, stockTokenAllowListAbi],
    ["HousePool", c.pool, housePoolAbi],
    ["SettlementOracle", c.oracle, settlementOracleAbi],
    ["FeeRouter", c.router, feeRouterAbi],
    ["ClsrStaking", c.staking, clsrStakingAbi],
  ];
  const [name, , abi] = contracts.find(([, at]) => isAddressEqual(at, to)) ?? [];
  let asked: { what: string; args: readonly unknown[] } | null = null;
  try {
    if (name && abi) {
      const { functionName, args = [] } = decodeFunctionData({ abi, data: call.data });
      asked = { what: `${name}.${functionName}`, args: args as readonly unknown[] };
    }
  } catch {}
  return { to, name, asked };
}
/** Whether it is a function that a proposal of ours can be for, and so has a sentence. */
export const isKnown = (call: TimelockCall, c: TimelockContracts): boolean =>
  SENTENCES.has(taken(call, c).asked?.what ?? "");

/** One call in words. A call that is not known is never left out: its address, function and value are given. */
export function judged(call: TimelockCall, c: TimelockContracts): Judged {
  const { to, name, asked } = taken(call, c);
  const sends = call.value > 0n ? ` It sends ${formatEther(call.value)} ETH.` : "";
  try {
    if (!asked) throw new Error("not one of our contracts, or not a function of it");
    const { what, args } = asked;
    const sentence = SENTENCES.get(what);
    return {
      text: `${sentence ? sentence(args as never, c) : `${what}(${args.map(plain).join(", ")}).`}${sends}`,
      alarm: call.value > 0n || !ROUTINE.has(what),
    };
  } catch {
    const what = call.data === "0x" ? "without data" : `function ${call.data.slice(0, 10)}`;
    return { text: `AN UNKNOWN CALL to ${name ?? to}, ${what}.${sends}`, alarm: true };
  }
}
export const inWords = (call: TimelockCall, c: TimelockContracts): string => judged(call, c).text;

/** A chat message holds 2,000 characters, and an alert has more to say than this. */
const TEXT_MAX = 1_200;
const ONE_MAX = 400;
const clip = (s: string) => (s.length > ONE_MAX ? `${s.slice(0, ONE_MAX - 1)}…` : s);

/** The calls in one text: every alarming one on top, then harmless ones up to `max` in all, and how many are left out.
 *  When not even the alarming ones fit, the text begins with that. */
export function summary(calls: readonly Judged[], max = 4): string {
  const alarms = calls.filter((x) => x.alarm).map((x) => clip(x.text));
  const harmless = calls.filter((x) => !x.alarm).map((x) => clip(x.text));
  const shown: string[] = [];
  for (let room = TEXT_MAX; shown.length < alarms.length; ) {
    const next = alarms[shown.length] as string;
    room -= next.length + 1;
    if (room < 0) break;
    shown.push(next);
  }
  const hidden = alarms.length - shown.length;
  const warning = hidden
    ? [
        `${alarms.length} CALLS THAT CAN DO HARM, AND ONLY ${shown.length} OF THEM ARE IN THIS TEXT. READ THEM ALL.`,
      ]
    : [];
  const rest = hidden ? [] : harmless.slice(0, Math.max(0, max - shown.length));
  const left = calls.length - shown.length - rest.length;
  return [...warning, ...shown, ...rest, ...(left > 0 ? [`And ${left} more.`] : [])].join(" ");
}

const plain = (x: unknown): string =>
  typeof x === "object" && x !== null ? `(${Object.values(x).map(plain).join(", ")})` : String(x);
