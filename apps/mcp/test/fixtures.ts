import { settlement } from "@closari/core";
import type { Address, Hex } from "viem";
import { encodeAbiParameters, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { BuildBody } from "../src/api/client.ts";
import type {
  BuildResult,
  ClaimsBuild,
  Geo,
  IntentRecord,
  Market,
  MarketDetail,
  PoolCall,
  Positions,
  Quote,
  RelayResult,
} from "../src/api/types.ts";
import { honestClaims, honestPool, honestTrade } from "./honest.ts";

export const OWNER_KEY: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const OWNER: Address = privateKeyToAccount(OWNER_KEY).address;
export const MARKET_ADDR: Address = "0x00000000000000000000000000000000000000A1";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const HALT = 1_795_617_000; // Wed 2026-11-25 09:30 ET, the open: trading ends
const CLOSE = 1_795_640_400; // 16:00 ET: the result follows

export const RULE = {
  text: settlement.CLOSE_RULE_TEXT,
  settlement: settlement.SETTLEMENT_RULE,
  outcome: "Outcome 1 if the NVDA settlement price for 2026-11-25 is above 190.00, else outcome 0.",
  halt: "Trading ends at 2026-11-25T14:30:00.000Z, when the US market opens on that day. The result follows after the close at 2026-11-25T21:00:00.000Z.",
  void: settlement.VOID_RULE,
};

export const MARKET: Market = {
  address: MARKET_ADDR,
  token: "0x00000000000000000000000000000000000000C3",
  ticker: "NVDA",
  date: "2026-11-25",
  dayId: 20782,
  kind: "ABOVE",
  outcomes: 2,
  edges8: ["19000000000"],
  state: "TRADING",
  winner: null,
  voidReason: null,
  haltTs: HALT,
  closeTs: CLOSE,
  lastPricesWad: ["380000000000000000", "620000000000000000"],
  volume: "1250000000",
  rule: RULE,
};
export const MARKET_DETAIL: MarketDetail = {
  ...MARKET,
  live: { block: 121, state: "TRADING", pricesWad: ["376000000000000000", "624100000000000000"] },
};

export const QUOTE: Quote = {
  block: 121,
  blockTs: 1_795_610_000,
  side: "buy",
  outcome: 1,
  shares: "100000000",
  gross: "62410000",
  fee: "312050",
  total: "62722050",
  avgPriceWad: "624100000000000000",
  pricesWad: ["376000000000000000", "624100000000000000"],
  priceAfterWad: ["372000000000000000", "628000000000000000"],
  priceAfterSource: "offchain",
  discountBps: 0,
  rampActive: false,
  haltTs: HALT,
};

const TRADE_TYPE =
  "ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)";
export const INTENT = {
  market: MARKET_ADDR,
  owner: OWNER,
  outcome: 1,
  shares: "100000000",
  maxTotal: "63035661",
  deadline: "1795610120",
  builder: ZERO,
  salt: `0x${"5a".repeat(32)}` as Hex,
};
/** LMSRMarket._intentHash, as M5a's intentHash computes it. */
export const INTENT_ID: Hex = keccak256(
  encodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "address" },
      { type: "address" },
      { type: "uint8" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint64" },
      { type: "address" },
      { type: "bytes32" },
    ],
    [
      keccak256(toBytes(TRADE_TYPE)),
      INTENT.market,
      INTENT.owner,
      INTENT.outcome,
      BigInt(INTENT.shares),
      BigInt(INTENT.maxTotal),
      BigInt(INTENT.deadline),
      INTENT.builder,
      INTENT.salt,
    ],
  ),
);

/** The order of INTENT, built as the API builds it. */
const ORDER = { market: MARKET_ADDR, owner: OWNER, outcome: 1, shares: INTENT.shares } as const;
const built = (body: Pick<BuildBody, "side" | "mode">): BuildResult =>
  honestTrade({ ...ORDER, ...body });
export const BUILD_EIP3009 = built({ side: "buy", mode: "eip3009" });
export const BUILD_PERMIT2 = built({ side: "buy", mode: "permit2" });
export const BUILD_SELL = built({ side: "sell", mode: "auto" });

export const RELAY: RelayResult = { relayId: 7, txHash: `0x${"ab".repeat(32)}` };

export const POSITIONS: Positions = {
  account: OWNER,
  positions: [
    {
      market: MARKET_ADDR,
      ticker: "NVDA",
      date: "2026-11-25",
      kind: "ABOVE",
      state: "TRADING",
      haltTs: HALT,
      outcome: 1,
      shares: "100000000",
    },
  ],
  claimable: [{ market: "0x00000000000000000000000000000000000000D4", amount: "25000000" }],
  deferred: [],
};

export const CLAIMS: ClaimsBuild = honestClaims(OWNER, [
  { market: "0x00000000000000000000000000000000000000D4", amount: "25000000" },
  { market: "0x00000000000000000000000000000000000000E5", amount: "5000" },
]);

export const GEO_OPEN: Geo = {
  country: "JP",
  region: null,
  blocked: false,
  reason: null,
  mode: "header",
};

export const INTENT_DEADLINE = Number(INTENT.deadline);
export const INTENT_RECORD: IntentRecord = {
  intentId: INTENT_ID,
  owner: OWNER,
  market: MARKET_ADDR,
  mode: "eip3009",
  deadline: INTENT_DEADLINE,
  stored: true,
  modeCurrent: true,
  executed: false,
  relay: null,
};
export const TX_HASH: Hex = `0x${"cd".repeat(32)}`;
export const relayRow = (
  status: "sent" | "mined" | "reverted" | "dropped" | "superseded",
  txHash: Hex | null = TX_HASH,
) => ({ relayId: 7, txHash, status, errorCode: null, createdAt: INTENT_DEADLINE - 100 });

/** The three M5a Task 10 relay refusals. */
export const RELAY_REFUSALS = [
  ["RELAY_OWNER_CONTRACT", 422, "The owner address has code, so the relayer refuses it."],
  ["RELAY_GAS_LIMIT", 422, "The estimated gas is above the relay gas ceiling."],
  ["RELAY_FEE_CAP", 503, "The network fee is above the relayer's cap."],
] as const;

export const STATUS = {
  indexer: { cursor: 120 },
  relay: {
    enabled: true,
    paused: false,
    caps: { perAccount: 20, trades: 500, gasWei: null, maxGasPerTrade: "900000" },
  },
};

export const POOL_CLAIM = honestPool({ kind: "claimWithdrawal", receiver: OWNER }) as PoolCall;
export const ACCOUNT_LP = (owed: string, queued: unknown[] = []) => ({
  account: OWNER,
  lp: { owedWithdrawal: owed, shares: "0" },
  queuedRequests: queued,
});
