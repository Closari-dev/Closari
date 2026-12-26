import { type Address, BaseError, type Hex } from "viem";
import type {
  DayInfoRead,
  MarketConfigRead,
  PoolSnap,
  Reader,
  RequestRead,
  TxRead,
} from "../../src/reader.ts";
import { A, blockHash, T0 } from "./logs.ts";

/** What viem throws for anvil's answer to a read at a block it holds no state for: pruned, or not reached yet. */
export const outOfRange = (height: number, requested: number) =>
  new BaseError("Invalid parameters were provided to the RPC method.", {
    details: `BlockOutOfRangeError: block height is ${height} but requested was ${requested}`,
  });

export const SENDER = A(0x5e);
export type StubState = {
  dayInfos: Map<string, DayInfoRead>;
  configs: Map<Address, MarketConfigRead>;
  claimables: Map<string, bigint>;
  requests: Map<bigint, RequestRead>;
  flags: Map<string, boolean>;
  shares: Map<string, bigint>;
  pool: PoolSnap | null;
  txs: Map<Hex, TxRead>;
  descriptions: Map<Address, string>;
  symbols: Map<Address, string>;
  /** View → stock token; none: the address is the token itself. */
  stockTokens: Map<Address, Address>;
  hashes: Map<number, Hex>;
  calls: string[];
};

export function stubReader(over: Partial<StubState> = {}): Reader & { state: StubState } {
  const s: StubState = {
    dayInfos: new Map(),
    configs: new Map(),
    claimables: new Map(),
    requests: new Map(),
    flags: new Map(),
    shares: new Map(),
    pool: null,
    txs: new Map(),
    descriptions: new Map(),
    symbols: new Map(),
    stockTokens: new Map(),
    hashes: new Map(),
    calls: [],
    ...over,
  };
  const need = <T>(v: T | undefined, what: string): T => {
    if (v === undefined) throw new Error(`stub reader has no ${what}`);
    return v;
  };
  return {
    state: s,
    block: async (n) => ({
      hash: s.hashes.get(Number(n)) ?? blockHash(Number(n)),
      timestamp: T0 + Number(n) * 12,
    }),
    dayInfo: async (t, d) => need(s.dayInfos.get(`${t}|${d}`), `dayInfo ${t} ${d}`),
    marketConfig: async (m) => need(s.configs.get(m), `config ${m}`),
    symbol: async (t) => s.symbols.get(t) ?? null,
    stockToken: async (t) => s.stockTokens.get(t) ?? null,
    request: async (id) => need(s.requests.get(id), `request ${id}`),
    builderClaimed: async (b, m) => s.flags.get(`${b}|${m}`) ?? false,
    claimable: async (m, a) => s.claimables.get(`${m}|${a}`) ?? 0n,
    shares: async (m, o, i) => s.shares.get(`${m}|${o}|${i}`) ?? 0n,
    poolSnapshot: async (b) => {
      s.calls.push(`pool:${b}`);
      return s.pool;
    },
    tx: async (h) => s.txs.get(h) ?? { from: SENDER, to: null, input: "0x", value: 0n },
    receipt: async () => ({ gasUsed: 100_000n }),
    description: async (f) => s.descriptions.get(f) ?? null,
  };
}
