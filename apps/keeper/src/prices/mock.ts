import { type Side, Tier, type TierValue } from "@closari/hermes";
import { type Address, encodeAbiParameters, encodePacked, type Hex, keccak256 } from "viem";
import type { PriceChoice, PriceRequest, PriceSource } from "./source.ts";

export const MOCK_CONF_BPS = 5n;

export type MockPlan = (
  req: PriceRequest,
) => { tier?: TierValue; price8?: bigint } | null | undefined;

const PRICE = [
  { name: "price", type: "int64" },
  { name: "conf", type: "uint64" },
  { name: "expo", type: "int32" },
  { name: "publishTime", type: "uint256" },
] as const;
const FEED = [
  {
    type: "tuple",
    components: [
      { name: "id", type: "bytes32" },
      { name: "price", type: "tuple", components: PRICE },
      { name: "emaPrice", type: "tuple", components: PRICE },
    ],
  },
  { type: "uint64" },
] as const;

/** The bytes MockPyth parses: abi.encode(PythStructs.PriceFeed, uint64 prevPublishTime) (SettlementFixture._upd). */
export function encodeMockUpdate(
  id: Hex,
  price8: bigint,
  conf8: bigint,
  publishTime: number,
  prev: number,
): Hex {
  const p = { price: price8, conf: conf8, expo: -8, publishTime: BigInt(publishTime) };
  return encodeAbiParameters(FEED, [{ id, price: p, emaPrice: p }, BigInt(prev)]);
}

/** A deterministic move of −2% to +2% from the reference, per token and second. */
export function mockPrice8(token: Address, anchor: number, ref: bigint): bigint {
  const h = BigInt(keccak256(encodePacked(["address", "uint64"], [token, BigInt(anchor)])));
  const bps = BigInt(Number(h % 401n) - 200);
  return ref + (ref * bps) / 10_000n;
}

/** Publish times that make the update the first one in exactly the requested tier's window. */
export function mockTimes(
  side: Side,
  anchor: number,
  tier: TierValue,
): { publishTime: number; prev: number } {
  if (side === "close") {
    if (tier === Tier.A) return { publishTime: anchor, prev: anchor - 1 };
    if (tier === Tier.B) return { publishTime: anchor - 3, prev: anchor - 6 };
    return { publishTime: anchor - 30, prev: anchor - 61 };
  }
  if (tier === Tier.A) return { publishTime: anchor, prev: anchor - 1 };
  if (tier === Tier.B) return { publishTime: anchor + 3, prev: anchor - 1 };
  return { publishTime: anchor + 30, prev: anchor - 1 };
}

/** Prices for anvil, where the oracle reads MockPyth (spec adjustment 1). */
export class MockSource implements PriceSource {
  readonly kind = "mock" as const;
  plan?: MockPlan;

  constructor(private readonly opts: { defaultPrice8: bigint; plan?: MockPlan }) {
    this.plan = opts.plan;
  }

  async select(req: PriceRequest): Promise<PriceChoice | null> {
    const p = this.plan?.(req);
    if (p === null) return null;
    const tier = p?.tier ?? Tier.A;
    if (tier < req.minTier) return null;
    const ref = req.refPrice8 > 0n ? req.refPrice8 : this.opts.defaultPrice8;
    const price8 = p?.price8 ?? mockPrice8(req.token, req.anchor, ref);
    const t = mockTimes(req.side, req.anchor, tier);
    const conf = (price8 * MOCK_CONF_BPS) / 10_000n;
    return {
      tier,
      price8,
      updateData: [encodeMockUpdate(req.pythId, price8, conf, t.publishTime, t.prev)],
    };
  }

  async latest(req: Parameters<PriceSource["latest"]>[0]): Promise<Hex[] | null> {
    const price8 = req.refPrice8 > 0n ? req.refPrice8 : this.opts.defaultPrice8;
    return [
      encodeMockUpdate(
        req.pythId,
        price8,
        (price8 * MOCK_CONF_BPS) / 10_000n,
        req.now,
        req.now - 1,
      ),
    ];
  }
}
