import { describe, expect, test } from "bun:test";
import {
  fitsWindow,
  type Hex,
  type PriceUpdate,
  Tier,
  type TierValue,
  tierWindow,
} from "@closari/hermes";
import { type Address, decodeAbiParameters } from "viem";
import { HermesSource } from "../../src/prices/hermes.ts";
import { encodeMockUpdate, MockSource, mockPrice8, mockTimes } from "../../src/prices/mock.ts";

const TOKEN = "0x1111111111111111111111111111111111111111" as Address;
const ID = `0x${"ab".repeat(32)}` as Hex;
const C = 1_795_640_400;
const O = 1_795_617_000;
const FEED_TUPLE = [
  {
    type: "tuple",
    components: [
      { name: "id", type: "bytes32" },
      {
        name: "price",
        type: "tuple",
        components: [
          { name: "price", type: "int64" },
          { name: "conf", type: "uint64" },
          { name: "expo", type: "int32" },
          { name: "publishTime", type: "uint256" },
        ],
      },
      {
        name: "emaPrice",
        type: "tuple",
        components: [
          { name: "price", type: "int64" },
          { name: "conf", type: "uint64" },
          { name: "expo", type: "int32" },
          { name: "publishTime", type: "uint256" },
        ],
      },
    ],
  },
  { type: "uint64" },
] as const;

describe("MockSource", () => {
  test("encodes the MockPyth layout: (PriceFeed, uint64 prevPublishTime)", () => {
    const data = encodeMockUpdate(ID, 18_812_000_000n, 9_000_000n, C, C - 1);
    const [feed, prev] = decodeAbiParameters(FEED_TUPLE, data);
    expect(feed.id).toBe(ID);
    expect(feed.price).toEqual({
      price: 18_812_000_000n,
      conf: 9_000_000n,
      expo: -8,
      publishTime: BigInt(C),
    });
    expect(feed.emaPrice).toEqual(feed.price);
    expect(prev).toBe(BigInt(C - 1));
  });

  test("mock times always fit the tier's window", () => {
    for (const side of ["open", "close"] as const) {
      const anchor = side === "open" ? O : C;
      for (const tier of [Tier.A, Tier.B, Tier.C] as TierValue[]) {
        const t = mockTimes(side, anchor, tier);
        const u: PriceUpdate = {
          updateData: [],
          price: 1n,
          conf: 0n,
          expo: -8,
          publishTime: t.publishTime,
          prevPublishTime: t.prev,
        };
        expect(fitsWindow(u, tierWindow(side, anchor, tier))).toBe(true);
        if (tier !== Tier.A) expect(fitsWindow(u, tierWindow(side, anchor, Tier.A))).toBe(false);
      }
    }
  });

  test("prices move at most 2% from the reference and repeat for the same token and second", () => {
    const ref = 18_812_000_000n;
    for (let i = 0; i < 50; i++) {
      const p = mockPrice8(TOKEN, C + i, ref);
      expect(p).toBeGreaterThanOrEqual(ref - (ref * 200n) / 10_000n);
      expect(p).toBeLessThanOrEqual(ref + (ref * 200n) / 10_000n);
      expect(mockPrice8(TOKEN, C + i, ref)).toBe(p);
    }
  });

  test("tier A by default; a plan can force a tier, a price or no price", async () => {
    const m = new MockSource({ defaultPrice8: 10_000_000_000n });
    const req = {
      token: TOKEN,
      pythId: ID,
      side: "close" as const,
      anchor: C,
      minTier: Tier.C as TierValue,
      refPrice8: 18_812_000_000n,
    };
    const a = await m.select(req);
    expect(a?.tier).toBe(Tier.A);
    expect(a?.price8).toBe(mockPrice8(TOKEN, C, 18_812_000_000n));
    m.plan = () => ({ tier: Tier.B, price8: 5n });
    expect(await m.select(req)).toMatchObject({ tier: Tier.B, price8: 5n });
    expect(await m.select({ ...req, minTier: Tier.A })).toBeNull(); // B is not higher than a stored B
    m.plan = () => null;
    expect(await m.select(req)).toBeNull();
  });

  test("latest uses the reference, else the default price, at the given second", async () => {
    const m = new MockSource({ defaultPrice8: 7_000_000_000n });
    const [d] = (await m.latest({ token: TOKEN, pythId: ID, refPrice8: 0n, now: 1234 })) ?? [];
    const [feed, prev] = decodeAbiParameters(FEED_TUPLE, d as Hex);
    expect(feed.price.price).toBe(7_000_000_000n);
    expect(feed.price.publishTime).toBe(1234n);
    expect(prev).toBe(1233n);
  });
});

describe("HermesSource", () => {
  test("wraps selectTier and the latest update", async () => {
    const upd = (pt: number, prev: number): PriceUpdate => ({
      updateData: ["0xaa"],
      price: 1n,
      conf: 0n,
      expo: -8,
      publishTime: pt,
      prevPublishTime: prev,
    });
    const src = new HermesSource({
      fetchUpdateAt: async (_id, ts) => (ts <= C - 3 ? upd(C - 3, C - 9) : null),
      latestUpdate: async () => upd(99, 98),
    });
    const r = await src.select({
      token: TOKEN,
      pythId: ID,
      side: "close",
      anchor: C,
      minTier: Tier.C,
      refPrice8: 0n,
    });
    expect(r).toEqual({ tier: Tier.B, updateData: ["0xaa"] });
    expect(await src.latest({ token: TOKEN, pythId: ID, refPrice8: 0n, now: 100 })).toEqual([
      "0xaa",
    ]);
  });
});
