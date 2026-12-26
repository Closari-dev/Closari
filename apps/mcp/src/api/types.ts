// A local mirror of the M5a §8 responses the MCP acts on (spec D3, D16). Loose objects: /v1 changes are additive.
import type { Address, Hex } from "viem";
import { z } from "zod";

// Parsed values are typed as viem's Address and Hex so they feed the client's typed inputs directly.
const zHexStr = z.string().regex(/^0x[0-9a-fA-F]*$/);
const zHex = zHexStr.transform((s) => s as Hex);
const zHash = zHexStr.length(66).transform((s) => s as Hex);
const zAddr = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .transform((s) => s as Address);
const zUintStr = z.string().regex(/^\d+$/);
const zState = z.enum(["TRADING", "RESOLVED", "VOIDED"]);

export const zMeta = z.looseObject({
  apiVersion: z.literal("1"),
  chainId: z.number().int(),
  indexedBlock: z.number().int().nullable(),
  headBlock: z.number().int().nullable(),
});
export type Meta = z.infer<typeof zMeta>;

export const zQuote = z.looseObject({
  block: z.number().int(),
  blockTs: z.number().int(),
  side: z.enum(["buy", "sell"]),
  outcome: z.number().int(),
  shares: zUintStr,
  gross: zUintStr,
  fee: zUintStr,
  total: zUintStr,
  avgPriceWad: zUintStr,
  pricesWad: z.array(zUintStr),
  priceAfterWad: z.array(zUintStr),
  priceAfterSource: z.literal("offchain"),
  discountBps: z.number().int(),
  rampActive: z.boolean(),
  haltTs: z.number().int(),
});
export type Quote = z.infer<typeof zQuote>;

const zIntent = z.looseObject({
  market: zAddr,
  owner: zAddr,
  outcome: z.number().int(),
  shares: zUintStr,
  maxTotal: zUintStr,
  deadline: zUintStr,
  builder: zAddr,
  salt: zHex,
});
const zTx = z.looseObject({ to: zAddr, data: zHex, value: z.literal("0"), gas: zUintStr });
export const zTypedData = z.looseObject({
  domain: z.record(z.string(), z.unknown()),
  types: z.record(z.string(), z.array(z.looseObject({ name: z.string(), type: z.string() }))),
  primaryType: z.string(),
  message: z.record(z.string(), z.unknown()),
});
export const zBuildResult = z.looseObject({
  intentId: zHash,
  mode: z.enum(["eip3009", "permit2", "direct"]),
  intent: zIntent,
  quote: zQuote,
  typedData: zTypedData.nullable(),
  witnessTypeString: z.string().nullable(),
  direct: zTx,
  approve: z.looseObject({ to: zAddr, data: zHex, spender: zAddr, amount: zUintStr }).nullable(),
  fundsChecked: z.boolean(),
  gasSource: z.enum(["estimate", "fallback"]),
});
export type BuildResult = z.infer<typeof zBuildResult>;

export const zRelayResult = z.looseObject({ relayId: z.number().int(), txHash: zHash });
export type RelayResult = z.infer<typeof zRelayResult>;

export const zMarket = z.looseObject({
  address: zAddr,
  token: zAddr,
  /** `token` is Closari's view of the stock, and `stockToken` what people hold. An API of an earlier build has neither field. */
  tokenIsView: z.boolean().optional(),
  stockToken: zAddr.optional(),
  ticker: z.string(),
  date: z.string(),
  dayId: z.number().int(),
  kind: z.enum(["ABOVE", "RANGE"]),
  outcomes: z.number().int(),
  edges8: z.array(zUintStr),
  state: zState,
  winner: z.number().int().nullable(),
  voidReason: z.string().nullable(),
  haltTs: z.number().int(),
  closeTs: z.number().int(),
  lastPricesWad: z.array(zUintStr),
  volume: zUintStr,
  rule: z.looseObject({
    settlement: z.string(),
    outcome: z.string(),
    halt: z.string(),
    void: z.string(),
  }),
});
export type Market = z.infer<typeof zMarket>;
export const zMarketDetail = zMarket.extend({
  live: z.looseObject({ block: z.number().int(), state: zState, pricesWad: z.array(zUintStr) }),
});
export type MarketDetail = z.infer<typeof zMarketDetail>;

export const zPositions = z.looseObject({
  account: zAddr,
  positions: z.array(
    z.looseObject({
      market: zAddr,
      ticker: z.string().nullable(),
      date: z.string(),
      kind: z.string(),
      state: z.string(),
      haltTs: z.number().int(),
      outcome: z.number().int(),
      shares: zUintStr,
    }),
  ),
  claimable: z.array(z.looseObject({ market: zAddr, amount: zUintStr })),
  deferred: z.array(z.looseObject({ market: zAddr, amount: zUintStr, block: z.number().int() })),
});
export type Positions = z.infer<typeof zPositions>;

export const zClaimsBuild = z.looseObject({
  account: zAddr,
  calls: z.array(
    z.looseObject({
      market: zAddr,
      amount: zUintStr,
      to: zAddr,
      data: zHex,
      value: z.literal("0"),
    }),
  ),
});
export type ClaimsBuild = z.infer<typeof zClaimsBuild>;

/** The settlement record (core proof.Bundle: Chainlink round evidence) plus the server's summary. The verifier reads
 *  the rest itself. */
export const zSettlement = z.looseObject({
  token: zAddr,
  ticker: z.string(),
  dayId: z.number().int(),
  date: z.string(),
  clFeed: zAddr,
  multiplierSnapshot: zUintStr,
  close: z.looseObject({
    final: z.boolean(),
    dayVoid: z.string(),
    round: z.looseObject({ roundId: zUintStr }).nullable(),
  }),
  markets: z.array(z.unknown()),
  verification: z
    .looseObject({
      level: z.number().int(),
      ok: z.boolean(),
      /** M5a: null when no recompute ran (a malformed or incomplete record). */
      recomputeOk: z.boolean().nullable(),
    })
    .nullable(),
  summary: z
    .looseObject({
      level: z.number().int(),
      verifyOk: z.boolean(),
      recomputeOk: z.boolean().nullable(),
    })
    .optional(),
});
export type Settlement = z.infer<typeof zSettlement>;
/** The stub that the indexer stores for a day whose record it cannot build: a reason, and no close or markets. */
export const zIncompleteSettlement = z.looseObject({
  incomplete: z.literal(true),
  reason: z.string(),
  token: zAddr,
  ticker: z.string(),
  dayId: z.number().int(),
  date: z.string(),
});
export type IncompleteSettlement = z.infer<typeof zIncompleteSettlement>;
export const zSettlementAnswer = z.union([zIncompleteSettlement, zSettlement]);
export const isIncomplete = (s: Settlement | IncompleteSettlement): s is IncompleteSettlement =>
  s.incomplete === true;

export const zGeo = z.looseObject({ blocked: z.boolean(), mode: z.string() });
export type Geo = z.infer<typeof zGeo>;
export const zApiKey = z.looseObject({
  key: z.string().regex(/^cls_[A-Za-z0-9_-]{43}$/),
  prefix: z.string(),
});
export type ApiKeyResult = z.infer<typeof zApiKey>;
export const zIntentRecord = z.looseObject({
  intentId: zHash,
  owner: zAddr,
  market: zAddr,
  mode: z.enum(["eip3009", "permit2", "direct"]),
  /** Null once the stored intent is purged (stored: false). */
  deadline: z.number().int().nullable(),
  stored: z.boolean(),
  modeCurrent: z.boolean().nullable(),
  executed: z.boolean().nullable(),
  relay: z
    .looseObject({
      relayId: z.number().int(),
      txHash: zHash.nullable(),
      status: z.enum(["sent", "mined", "reverted", "dropped", "superseded"]),
      errorCode: z.string().nullable(),
      createdAt: z.number().int(),
    })
    .nullable(),
});
export type IntentRecord = z.infer<typeof zIntentRecord>;

export const zPoolCall = z.looseObject({
  kind: z.literal("claimWithdrawal"),
  call: z.looseObject({ to: zAddr, data: zHex, value: z.literal("0") }),
});
export type PoolCall = z.infer<typeof zPoolCall>;

/** POST /v1/pool/build for an LP exit (M5a pool.build): withdrawInstant or requestWithdraw. */
export const zPoolWithdraw = z.looseObject({
  kind: z.enum(["withdrawInstant", "requestWithdraw"]),
  call: z.looseObject({ to: zAddr, data: zHex, value: z.literal("0") }),
});
export type PoolWithdraw = z.infer<typeof zPoolWithdraw>;

export const zAccount = z.looseObject({
  lp: z.looseObject({ owedWithdrawal: zUintStr.optional() }).optional(),
  queuedRequests: z.array(z.unknown()).optional(),
});
export type Account = z.infer<typeof zAccount>;

export const zStatus = z.looseObject({
  relay: z
    .looseObject({
      enabled: z.boolean(),
      paused: z.boolean(),
      caps: z
        .looseObject({
          perAccount: z.number().int().optional(),
          trades: z.number().int().optional(),
          gasWei: z.string().nullable().optional(),
          maxGasPerTrade: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
});
export type Status = z.infer<typeof zStatus>;
export const zAny = z.unknown();
