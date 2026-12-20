import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import type { LogFilter, ServiceContracts } from "@closari/service";
import { type Abi, type AbiEvent, type Address, getAddress, type Hex, toEventSelector } from "viem";

export type CoreName =
  | "calendar"
  | "allowList"
  | "factory"
  | "oracle"
  | "pool"
  | "router"
  | "staking";

/** Spec §4: the events ingested from each core contract. */
export const CORE_EVENT_NAMES: Record<CoreName, readonly string[]> = {
  calendar: ["SessionSet"],
  allowList: ["AssetSet"],
  factory: [
    "DayListed",
    "MarketSkipped",
    "ListingPaused",
    "SkipSet",
    "TemplateSet",
    "ListingBountySet",
    "FeesSet",
    "GuardianVoided",
  ],
  oracle: ["CloseSubmitted", "CrossCheck", "DayFinal", "OpenRecorded", "OpenFinal", "BountiesSet"],
  pool: [
    "Deposit",
    "WithdrawInstant",
    "WithdrawQueued",
    "WithdrawProcessed",
    "Allocated",
    "Swept",
    "WithdrawDeferred",
    "WithdrawClaimed",
    "LimitsSet",
  ],
  router: [
    "Distributed",
    "BountyFunded",
    "BountyCredited",
    "BuilderClaimed",
    "TreasuryClaimed",
    "TreasurySet",
    "PayoutDeferred",
  ],
  staking: ["Staked", "Unstaked", "TiersSet"],
};
export const MARKET_EVENT_NAMES = [
  "Trade",
  "Resolved",
  "Voided",
  "Claimed",
  "ClaimDeferred",
  "Swept",
] as const;

const ABIS: Record<CoreName, Abi> = {
  calendar: exchangeCalendarAbi,
  allowList: stockTokenAllowListAbi,
  factory: marketFactoryAbi,
  oracle: settlementOracleAbi,
  pool: housePoolAbi,
  router: feeRouterAbi,
  staking: clsrStakingAbi,
};

function pick(abi: Abi, names: readonly string[]): AbiEvent[] {
  return names.map((n) => {
    const e = abi.find((i) => i.type === "event" && i.name === n);
    if (!e) throw new Error(`event ${n} is not in the ABI`);
    return e as AbiEvent;
  });
}

export const CORE_EVENTS = Object.fromEntries(
  (Object.keys(CORE_EVENT_NAMES) as CoreName[]).map((k) => [k, pick(ABIS[k], CORE_EVENT_NAMES[k])]),
) as Record<CoreName, AbiEvent[]>;
export const MARKET_EVENTS: AbiEvent[] = pick(iLMSRMarketAbi, MARKET_EVENT_NAMES);
export const EVENTS_ABI: AbiEvent[] = [...Object.values(CORE_EVENTS).flat(), ...MARKET_EVENTS];

/** topic0 → the contract kinds allowed to emit it. */
export const TOPIC_OWNERS: Map<Hex, Set<CoreName | "market">> = (() => {
  const m = new Map<Hex, Set<CoreName | "market">>();
  const add = (e: AbiEvent, who: CoreName | "market") => {
    const t = toEventSelector(e);
    m.set(t, (m.get(t) ?? new Set()).add(who));
  };
  for (const k of Object.keys(CORE_EVENTS) as CoreName[]) for (const e of CORE_EVENTS[k]) add(e, k);
  for (const e of MARKET_EVENTS) add(e, "market");
  return m;
})();

export function coreAddresses(c: ServiceContracts): Map<Address, CoreName> {
  return new Map<Address, CoreName>([
    [getAddress(c.calendar), "calendar"],
    [getAddress(c.allowList), "allowList"],
    [getAddress(c.factory), "factory"],
    [getAddress(c.oracle), "oracle"],
    [getAddress(c.pool), "pool"],
    [getAddress(c.router), "router"],
    [getAddress(c.staking), "staking"],
  ]);
}

/** D10: core contracts by address; market events by topic only (the market set is unbounded). */
export function logFilters(c: ServiceContracts): LogFilter[] {
  return [
    {
      name: "core",
      address: [...coreAddresses(c).keys()],
      events: Object.values(CORE_EVENTS).flat(),
    },
    { name: "markets", events: MARKET_EVENTS },
  ];
}
