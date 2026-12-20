import type { Address, Hex } from "viem";
import { encodeAbiParameters, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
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

export const OWNER_KEY: Hex = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
export const OWNER: Address = privateKeyToAccount(OWNER_KEY).address;
export const MARKET_ADDR: Address = "0x00000000000000000000000000000000000000A1";
export const USDG_ADDR: Address = "0x00000000000000000000000000000000000000b2";
export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const HALT = 1_795_639_800;

export const RULE = {
  settlement:
    "Settles on Closari's own settlement price: a Pyth price published at the session close, in stock-token terms, cross-checked against Chainlink. It is not an exchange print.",
  outcome: "Outcome 1 if the NVDA settlement price for 2026-11-25 is above 190.00, else outcome 0.",
  halt: "Trading halts at 2026-11-25T20:50:00.000Z.",
  void: "If the settlement price is within its confidence band of an edge or of the open, or no valid price arrives in time, the market is voided and every position is paid at the market's void prices (its 60-minute average before the halt), not at cost.",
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
  blockTs: 1_795_630_000,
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
  deadline: "1795630120",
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

const DIRECT = { to: MARKET_ADDR, data: "0xd96a094a" as Hex, value: "0" as const, gas: "312500" };

export const BUILD_EIP3009: BuildResult = {
  intentId: INTENT_ID,
  mode: "eip3009",
  intent: INTENT,
  quote: QUOTE,
  typedData: {
    domain: { name: "Global Dollar", version: "1", chainId: 31337, verifyingContract: USDG_ADDR },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: {
      from: OWNER,
      to: MARKET_ADDR,
      value: INTENT.maxTotal,
      validAfter: "0",
      validBefore: INTENT.deadline,
      nonce: INTENT_ID,
    },
  },
  witnessTypeString: null,
  direct: DIRECT,
  approve: null,
  fundsChecked: true,
  gasSource: "estimate",
};

export const BUILD_PERMIT2: BuildResult = {
  ...BUILD_EIP3009,
  mode: "permit2",
  typedData: {
    domain: { name: "Permit2", chainId: 31337, verifyingContract: PERMIT2 },
    types: {
      PermitWitnessTransferFrom: [
        { name: "permitted", type: "TokenPermissions" },
        { name: "spender", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
        { name: "witness", type: "ClosariTrade" },
      ],
      TokenPermissions: [
        { name: "token", type: "address" },
        { name: "amount", type: "uint256" },
      ],
      ClosariTrade: [
        { name: "market", type: "address" },
        { name: "owner", type: "address" },
        { name: "outcome", type: "uint8" },
        { name: "shares", type: "uint256" },
        { name: "maxTotal", type: "uint256" },
        { name: "deadline", type: "uint64" },
        { name: "builder", type: "address" },
        { name: "salt", type: "bytes32" },
      ],
    },
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: { token: USDG_ADDR, amount: INTENT.maxTotal },
      spender: MARKET_ADDR,
      nonce: BigInt(INTENT_ID).toString(),
      deadline: INTENT.deadline,
      witness: INTENT,
    },
  },
  witnessTypeString: `ClosariTrade witness)${TRADE_TYPE}TokenPermissions(address token,uint256 amount)`,
  approve: { to: USDG_ADDR, data: "0x095ea7b3" as Hex, spender: PERMIT2, amount: INTENT.maxTotal },
};

export const BUILD_SELL: BuildResult = {
  ...BUILD_EIP3009,
  mode: "direct",
  quote: { ...QUOTE, side: "sell", total: "62097950" },
  intent: { ...INTENT, maxTotal: "61787460" },
  typedData: null,
  witnessTypeString: null,
};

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

export const CLAIMS: ClaimsBuild = {
  account: OWNER,
  calls: [
    {
      market: "0x00000000000000000000000000000000000000D4",
      amount: "25000000",
      to: "0x00000000000000000000000000000000000000D4",
      data: "0x1e83409a" as Hex,
      value: "0",
    },
    {
      market: "0x00000000000000000000000000000000000000E5",
      amount: "5000",
      to: "0x00000000000000000000000000000000000000E5",
      data: "0x1e83409a" as Hex,
      value: "0",
    },
  ],
};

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

export const POOL_CLAIM: PoolCall = {
  kind: "claimWithdrawal",
  call: { to: "0x00000000000000000000000000000000000000F6", data: "0x1234abcd", value: "0" },
};
export const ACCOUNT_LP = (owed: string, queued: unknown[] = []) => ({
  account: OWNER,
  lp: { owedWithdrawal: owed, shares: "0" },
  queuedRequests: queued,
});
