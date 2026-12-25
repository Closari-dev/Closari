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
import {
  type Abi,
  type AbiEvent,
  type Address,
  decodeEventLog,
  getAddress,
  type Hex,
  type Log,
  toEventSelector,
  zeroAddress,
} from "viem";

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
  oracle: ["CloseSettled", "DayFinal", "BountiesSet"],
  pool: [
    "Deposit",
    "WithdrawInstant",
    "WithdrawQueued",
    "WithdrawProcessed",
    "Allocated",
    "Swept",
    "WithdrawDeferred",
    "WithdrawClaimed",
    "TransferBooked",
    "LimitsSet",
    "DepositCapSet",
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

/** The core contracts, by address. */
export function logFilters(c: ServiceContracts): LogFilter[] {
  return [
    {
      name: "core",
      address: [...coreAddresses(c).keys()],
      events: Object.values(CORE_EVENTS).flat(),
    },
  ];
}

const DAY_LISTED = CORE_EVENTS.factory.find((e) => e.name === "DayListed") as AbiEvent;

/** The markets, by address too: public RPCs refuse a request for logs without one. Those known before the page, and those that
 *  the factory lists in it: they can have trades in the same page. A listing that does not decode stops the page here, for its
 *  markets would be missed. */
export function marketFilter(
  c: Pick<ServiceContracts, "factory">,
  known: Iterable<Address>,
  logs: readonly Log[],
): LogFilter {
  const factory = getAddress(c.factory);
  const listed = logs
    .filter((l) => l.topics[0] === toEventSelector(DAY_LISTED) && getAddress(l.address) === factory)
    .flatMap((l) => {
      const { args } = decodeEventLog({ abi: [DAY_LISTED], data: l.data, topics: l.topics });
      return (args as unknown as { markets: readonly Address[] }).markets;
    })
    .filter((m) => m !== zeroAddress)
    .map((m) => getAddress(m));
  return { name: "markets", address: [...new Set([...known, ...listed])], events: MARKET_EVENTS };
}
