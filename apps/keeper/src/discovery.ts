import type { Contracts } from "@closari/service";
import { type Address, getAbiItem, getAddress, type PublicClient } from "viem";
import { housePoolAbi, iLMSRMarketAbi, marketFactoryAbi, stockTokenAllowListAbi } from "./abis.ts";

export const DISCOVERY_EVENTS = [
  getAbiItem({ abi: marketFactoryAbi, name: "DayListed" }),
  getAbiItem({ abi: stockTokenAllowListAbi, name: "AssetSet" }),
  getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" }),
  getAbiItem({ abi: iLMSRMarketAbi, name: "ClaimDeferred" }),
  getAbiItem({ abi: housePoolAbi, name: "WithdrawDeferred" }),
] as const;

export type SeenLog = {
  eventName: string;
  address: Address;
  blockNumber: bigint;
  logIndex: number;
  args: Record<string, unknown>;
};
export type TradeSeen = { market: Address; owner: Address; blockNumber: bigint };

const ZERO = "0x0000000000000000000000000000000000000000";

/** What the keeper learns from logs (M4 spec §4.2): listing blocks and markets, listed tokens, traders, deferred
 *  claims and deferred LP receivers. In memory only; a restart rescans from START_BLOCK. */
export class Discovery {
  cursor: bigint;
  readonly markets = new Map<Address, { token: Address; dayId: number }>();
  readonly traders = new Map<Address, Set<Address>>();
  readonly deferredClaims = new Map<Address, Set<Address>>();
  readonly deferredReceivers = new Set<Address>();
  readonly assets = new Map<Address, boolean>();
  private readonly factory: Address;
  private readonly allowList: Address;
  private readonly pool: Address;

  constructor(c: Pick<Contracts, "factory" | "allowList" | "pool">, startBlock: bigint) {
    this.factory = getAddress(c.factory);
    this.allowList = getAddress(c.allowList);
    this.pool = getAddress(c.pool);
    this.cursor = startBlock - 1n;
  }

  apply(logs: SeenLog[]): TradeSeen[] {
    const trades: TradeSeen[] = [];
    const sorted = [...logs].sort((a, b) =>
      a.blockNumber === b.blockNumber
        ? a.logIndex - b.logIndex
        : a.blockNumber < b.blockNumber
          ? -1
          : 1,
    );
    for (const l of sorted) {
      const at = getAddress(l.address);
      const a = l.args;
      switch (l.eventName) {
        case "DayListed":
          if (at !== this.factory) break;
          for (const m of (a.markets as Address[]) ?? []) {
            if (m !== ZERO)
              this.markets.set(getAddress(m), {
                token: getAddress(a.token as Address),
                dayId: Number(a.dayId),
              });
          }
          break;
        case "AssetSet":
          if (at === this.allowList)
            this.assets.set(
              getAddress(a.token as Address),
              Boolean((a.asset as { listed: boolean }).listed),
            );
          break;
        case "Trade":
          if (this.markets.has(at)) {
            const owner = getAddress(a.owner as Address);
            add(this.traders, at, owner);
            trades.push({ market: at, owner, blockNumber: l.blockNumber });
          }
          break;
        case "ClaimDeferred":
          if (this.markets.has(at)) add(this.deferredClaims, at, getAddress(a.account as Address));
          break;
        case "WithdrawDeferred":
          if (at === this.pool) this.deferredReceivers.add(getAddress(a.receiver as Address));
          break;
      }
    }
    // Sorting by block and log index puts every DayListed before the trades that follow it, in the same block too
    // (another transaction later in the listing's block can trade), so no trade of a known market is missed.
    return trades;
  }

  async sync(
    client: Pick<PublicClient, "getLogs">,
    toBlock: bigint,
    chunk: bigint,
  ): Promise<TradeSeen[]> {
    const trades: TradeSeen[] = [];
    let from = this.cursor + 1n;
    while (from <= toBlock) {
      const end = from + chunk - 1n < toBlock ? from + chunk - 1n : toBlock;
      const logs = (await client.getLogs({
        events: DISCOVERY_EVENTS,
        fromBlock: from,
        toBlock: end,
      })) as unknown as SeenLog[];
      trades.push(...this.apply(logs.map((l) => ({ ...l, logIndex: Number(l.logIndex) }))));
      this.cursor = end;
      from = end + 1n;
    }
    return trades;
  }

  listedTokens(): Address[] {
    return [...this.assets].filter(([, listed]) => listed).map(([t]) => t);
  }
}

function add(map: Map<Address, Set<Address>>, k: Address, v: Address) {
  const s = map.get(k) ?? new Set<Address>();
  s.add(v);
  map.set(k, s);
}
