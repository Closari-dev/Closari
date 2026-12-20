import { describe, expect, test } from "bun:test";
import type { Address, Hex } from "viem";
import { keccak256, toHex } from "viem";
import { proof } from "../src/index.ts";
import {
  accumulatorUpdates,
  flip,
  GUARDIANS,
  mockUpdate,
  type Px,
  priceMessage,
  setByte,
} from "./proof-fixture.ts";

const FEED = keccak256(toHex("local:NVDA"));
const OTHER = keccak256(toHex("local:TSLA"));
const OPEN = 1_795_617_000;
const CLOSE = 1_795_640_400;
const P = 19_000_000_000n;
const C = 9_000_000n;
const SETS = { 4: GUARDIANS };
/** Wormhole's own rules, independent of whatever guardian-sets.json pins. */
const TRUST: proof.TrustAnchors = {
  sources: [{ chain: proof.PYTHNET_CHAIN_ID, emitter: proof.PYTH_ACCUMULATOR_EMITTER }],
  quorum: "two-thirds",
};
const OPTS = { sets: SETS, trust: TRUST };
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

const px = (o: Partial<Px> = {}): Px => ({
  feedId: FEED,
  price: P,
  conf: C,
  expo: -8,
  publishTime: CLOSE,
  prevPublishTime: CLOSE - 1,
  ...o,
});
const sub = (updateData: Hex[] | null, o: Partial<proof.Submission> = {}): proof.Submission => ({
  tx: `0x${"11".repeat(32)}`,
  block: 100,
  sender: A(0x5e),
  tier: "A",
  price8: P.toString(),
  conf8: C.toString(),
  publishTime: CLOSE,
  updateFeeWei: "1",
  updateData,
  decoded: null,
  source: updateData ? "calldata" : "unavailable",
  ...o,
});
const market = (
  kind: "ABOVE" | "RANGE" | "UPDOWN",
  edges: bigint[],
  state: "RESOLVED" | "VOIDED",
  winner: number | null,
  voidReason: string | null,
): proof.BundleMarket => ({
  address: A(0xa000 + edges.length + (winner ?? 9)),
  kind,
  edges8: edges.map(String),
  state,
  winner,
  voidReason: voidReason as never,
  voidPricesWad: [],
  settlePrice8: state === "RESOLVED" ? P.toString() : null,
  recomputed: null,
});
function bundle(
  close: proof.Submission[],
  markets: proof.BundleMarket[],
  o: Partial<proof.Bundle> = {},
): proof.Bundle {
  return {
    token: A(0x7001),
    ticker: "NVDA",
    dayId: 20782,
    date: "2026-11-25",
    pythId: FEED,
    clFeed: A(0xc1),
    multiplierSnapshot: "1000000000000000000",
    refPrice8: "18812000000",
    openTs: OPEN,
    closeTs: CLOSE,
    close: {
      final: true,
      tier: close.at(-1)?.tier ?? "NONE",
      price8: P.toString(),
      conf8: C.toString(),
      publishTime: CLOSE,
      firstSubmitTs: CLOSE + 5,
      dayVoid: "NONE",
      finalKind: "tierA",
      finalTx: null,
      submissions: close,
    },
    crossCheck: {
      available: true,
      roundId: "1",
      answer8: P.toString(),
      updatedAt: CLOSE - 30,
      fresh: true,
      diffBps: 0,
    },
    open: null,
    markets,
    verification: null,
    ...o,
  };
}

async function signed(
  o: { setIndex?: number; signers?: number[]; emitterChain?: number; message?: Px } = {},
) {
  const msgs = [
    priceMessage(o.message ?? px()),
    priceMessage(px({ feedId: OTHER })),
    priceMessage(px({ feedId: keccak256(toHex("x")) })),
    priceMessage(px({ feedId: keccak256(toHex("y")) })),
  ];
  return accumulatorUpdates({
    messages: msgs,
    setIndex: o.setIndex ?? 4,
    signers: o.signers,
    emitterChain: o.emitterChain,
  });
}

describe("level 3 on a synthetic accumulator update", () => {
  test("a fully signed update for the feed reaches level 3 and recomputes the day", async () => {
    const [u0] = await signed();
    const b = bundle(
      [sub([u0 as Hex])],
      [
        market("ABOVE", [18_800_000_000n], "RESOLVED", 1, null),
        market("ABOVE", [P], "VOIDED", null, "TIE_ZONE"),
      ],
    );
    const v = await proof.verifyBundle(b, { ...OPTS, block: 9 });
    expect([v.level, v.ok, v.recomputeOk]).toEqual([3, true, true]);
    expect(v.markets.map((m) => m.matches)).toEqual([true, true]);
    expect(v.verifiedAtBlock).toBe(9);
    expect(v.verifier).toBe(proof.VERIFIER_VERSION);
  });

  test("the feed is found among several updates and messages", async () => {
    const all = await signed();
    const v = await proof.verifyBundle(bundle([sub([all[1] as Hex, all[0] as Hex])], []), OPTS);
    expect(v.level).toBe(3);
  });

  test("an unknown guardian-set index stops at level 2 and says so", async () => {
    const [u0] = await signed({ setIndex: 5 });
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), OPTS);
    expect(v.level).toBe(2);
    expect(v.checks["close.guardianSet"]).toBe(false);
    expect(v.notes.join(" ")).toContain("guardian set 5");
  });

  test("12 of 19 signatures is below quorum (13)", async () => {
    const [u0] = await signed({ signers: Array.from({ length: 12 }, (_, i) => i) });
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), OPTS);
    expect([v.level, v.checks["close.quorum"], v.checks["close.signatures"]]).toEqual([
      2,
      false,
      true,
    ]);
    const [u1] = await signed({ signers: Array.from({ length: 13 }, (_, i) => i + 6) });
    expect((await proof.verifyBundle(bundle([sub([u1 as Hex])], []), OPTS)).level).toBe(3);
  });

  test("under a majority rule 10 of 19 is quorum and 9 is not", async () => {
    const trust: proof.TrustAnchors = { ...TRUST, quorum: "majority" };
    const [u10] = await signed({ signers: Array.from({ length: 10 }, (_, i) => 2 * i) });
    const [u9] = await signed({ signers: Array.from({ length: 9 }, (_, i) => 2 * i) });
    const v10 = await proof.verifyBundle(bundle([sub([u10 as Hex])], []), { sets: SETS, trust });
    const v9 = await proof.verifyBundle(bundle([sub([u9 as Hex])], []), { sets: SETS, trust });
    expect([v10.level, v9.level, v9.checks["close.quorum"]]).toEqual([3, 2, false]);
  });

  test("quorum thresholds: Wormhole's floor(2n/3) + 1 and a majority floor(n/2) + 1", () => {
    expect([19, 13, 7, 5, 1].map((n) => proof.quorum(n, "two-thirds"))).toEqual([13, 9, 5, 4, 1]);
    expect([19, 13, 7, 5, 1].map((n) => proof.quorum(n, "majority"))).toEqual([10, 7, 4, 3, 1]);
  });

  test("a VAA from another emitter chain fails the emitter check", async () => {
    const [u0] = await signed({ emitterChain: 2 });
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), OPTS);
    expect([v.level, v.checks["close.emitter"]]).toEqual([1, false]);
  });

  test("the emitter is checked against the pinned data sources", async () => {
    const [u0] = await signed();
    const other: proof.TrustAnchors = {
      ...TRUST,
      sources: [{ chain: 26, emitter: `0x${"ab".repeat(32)}` }],
    };
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), {
      sets: SETS,
      trust: other,
    });
    expect([v.level, v.checks["close.emitter"]]).toEqual([1, false]);
  });
});

describe("tampering fails the check that covers it", () => {
  // Layout: PNAU(4) major minor trailing type(4) vaaLen(2) | vaa: version(1) index(4) n(1) sigs(66 each) body | …
  // body: timestamp(4) nonce(4) chain(2) emitter(32) sequence(8) consistency(1) | payload: AUWV(4) type(1) slot(8)
  // ring(4) root(20) | count(1) | msgLen(2) message(85) | nodes(1) node(20)…
  const VAA = 10;
  const SIG0 = VAA + 6;
  const BODY = SIG0 + 19 * 66;
  const PAYLOAD = BODY + 51;
  const ROOT = PAYLOAD + 17;
  const MSG = PAYLOAD + 37 + 3;

  test("a byte in the VAA body breaks the signatures", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(bundle([sub([flip(u0 as Hex, BODY + 1)])], []), OPTS);
    expect(v.checks["close.signatures"]).toBe(false);
    expect(v.level).toBe(2);
  });
  test("a signature byte breaks the signatures", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(bundle([sub([flip(u0 as Hex, SIG0 + 5)])], []), OPTS);
    expect(v.checks["close.signatures"]).toBe(false);
    expect(v.level).toBe(2);
  });
  test("a recovery byte outside 0..1 breaks the signatures (Wormhole adds 27 itself)", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(
      bundle([sub([setByte(u0 as Hex, SIG0 + 65, 27)])], []),
      OPTS,
    );
    expect([v.checks["close.signatures"], v.level]).toEqual([false, 2]);
  });
  test("a guardian index changed to another guardian breaks the signatures", async () => {
    const [u0] = await signed();
    const b = Buffer.from((u0 as Hex).slice(2), "hex");
    b[SIG0] = 1; // signature 0 now claims guardian 1 (and indexes are no longer ascending)
    const v = await proof.verifyBundle(bundle([sub([`0x${b.toString("hex")}` as Hex])], []), OPTS);
    expect(v.checks["close.signatures"]).toBe(false);
  });
  test("a repeated signature cannot make up the quorum", async () => {
    // 12 distinct signers, the last one repeated: 13 signatures, indexes not strictly ascending.
    const [u0] = await signed({ signers: [...Array.from({ length: 12 }, (_, i) => i), 11] });
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), OPTS);
    expect([v.checks["close.signatures"], v.level]).toEqual([false, 2]);
  });
  test("a proof node breaks the Merkle proof", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(
      bundle([sub([flip(u0 as Hex, ((u0 as Hex).length - 2) / 2 - 3)])], []),
      OPTS,
    );
    expect([v.checks["close.merkleProof"], v.level]).toEqual([false, 1]);
  });
  test("a forged price in the message, with the bundle to match, breaks the Merkle proof", async () => {
    const [u0] = await signed();
    const forged = flip(u0 as Hex, MSG + 1 + 32 + 7); // the low byte of the price
    const found = proof.decodeUpdateFor([forged], FEED);
    const price = found?.decoded.price as string;
    expect(price).not.toBe(P.toString());
    const b = bundle([sub([forged], { price8: price })], []);
    const v = await proof.verifyBundle({ ...b, close: { ...b.close, price8: price } }, OPTS);
    expect(v.checks["close.recompute"]).toBe(true);
    expect(v.checks["close.price8"]).toBe(true);
    expect([v.checks["close.merkleProof"], v.level, v.ok]).toEqual([false, 1, false]);
  });
  test("the signed root breaks the Merkle proof", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(bundle([sub([flip(u0 as Hex, ROOT + 3)])], []), OPTS);
    expect([v.checks["close.merkleProof"], v.level]).toEqual([false, 1]);
  });
  test("the payload magic breaks the payload root", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(bundle([sub([flip(u0 as Hex, PAYLOAD)])], []), OPTS);
    expect([v.checks["close.payloadRoot"], v.level]).toEqual([false, 1]);
  });
  test("the emitter address breaks the emitter check", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(bundle([sub([flip(u0 as Hex, BODY + 12)])], []), OPTS);
    expect([v.checks["close.emitter"], v.level]).toEqual([false, 1]);
  });
  test("the VAA version or the update's major version breaks the magic check", async () => {
    const [u0] = await signed();
    for (const at of [VAA, 4]) {
      const v = await proof.verifyBundle(bundle([sub([flip(u0 as Hex, at)])], []), OPTS);
      expect([v.checks["close.magic"], v.level]).toEqual([false, 1]);
    }
  });
  test("the PNAU magic or a trailing byte makes the update unreadable", async () => {
    const [u0] = await signed();
    for (const h of [flip(u0 as Hex, 0), `${u0}00` as Hex]) {
      const v = await proof.verifyBundle(bundle([sub([h])], []), OPTS);
      expect([v.checks["close.feedId"], v.level]).toEqual([false, 0]);
    }
  });
  test("a price changed in the bundle fails the price check", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(
      bundle([sub([u0 as Hex], { price8: (P + 1n).toString() })], []),
      OPTS,
    );
    expect([v.checks["close.price8"], v.level, v.ok]).toEqual([false, 0, false]);
  });
});

describe("level 1 (MockPyth) and level 0", () => {
  test("a tier B mock close: window, unique parse, recompute with a tie zone, an UPDOWN and a RANGE", async () => {
    const u0 = mockUpdate(px({ publishTime: CLOSE - 3, prevPublishTime: CLOSE - 6 }));
    const open: proof.SideResult = {
      final: true,
      tier: "A",
      price8: "18800000000",
      conf8: C.toString(),
      publishTime: null,
      firstSubmitTs: OPEN + 2,
      dayVoid: "NONE",
      finalKind: "tierA",
      finalTx: null,
      submissions: [
        sub(
          [
            mockUpdate(
              px({ price: 18_800_000_000n, publishTime: OPEN, prevPublishTime: OPEN - 1 }),
            ),
          ],
          { price8: "18800000000", publishTime: null },
        ),
      ],
    };
    const b = bundle(
      [sub([u0], { tier: "B", publishTime: CLOSE - 3 })],
      [
        market("ABOVE", [P], "VOIDED", null, "TIE_ZONE"),
        market("ABOVE", [18_000_000_000n], "RESOLVED", 1, null),
        market("RANGE", [18_500_000_000n, 19_500_000_000n], "RESOLVED", 1, null),
        market("UPDOWN", [], "RESOLVED", 1, null),
      ],
      { open },
    );
    const v = await proof.verifyBundle(b, OPTS);
    expect([v.level, v.ok, v.recomputeOk]).toEqual([1, true, true]);
    expect(v.markets.every((m) => m.matches)).toBe(true);
  });

  test("a publish time outside the tier's window, or a non-unique parse, fails", async () => {
    const late = mockUpdate(px({ publishTime: CLOSE - 10, prevPublishTime: CLOSE - 20 }));
    const v1 = await proof.verifyBundle(
      bundle([sub([late], { tier: "B", publishTime: CLOSE - 10 })], []),
      OPTS,
    );
    expect(v1.checks["close.tierWindow"]).toBe(false);
    const dup = mockUpdate(px({ prevPublishTime: CLOSE }));
    const v2 = await proof.verifyBundle(bundle([sub([dup])], []), OPTS);
    expect(v2.checks["close.uniqueParse"]).toBe(false);
  });

  test("like Pyth, the first update inside the window is the one parsed", async () => {
    const late = mockUpdate(
      px({ price: P - 5n, publishTime: CLOSE - 10, prevPublishTime: CLOSE - 20 }),
    );
    const good = mockUpdate(px({ publishTime: CLOSE - 3, prevPublishTime: CLOSE - 6 }));
    const v = await proof.verifyBundle(
      bundle([sub([late, good], { tier: "B", publishTime: CLOSE - 3 })], []),
      OPTS,
    );
    expect([v.level, v.ok]).toEqual([1, true]);
  });

  test("an altered outcome in the bundle is a recompute mismatch", async () => {
    const v = await proof.verifyBundle(
      bundle([sub([mockUpdate(px())])], [market("ABOVE", [18_000_000_000n], "RESOLVED", 0, null)]),
      OPTS,
    );
    expect([v.recomputeOk, v.markets[0]?.matches]).toEqual([false, false]);
  });

  test("an altered close price in the bundle is a close recompute mismatch", async () => {
    const b = bundle([sub([mockUpdate(px())])], []);
    const v = await proof.verifyBundle(
      { ...b, close: { ...b.close, price8: (P - 1n).toString() } },
      OPTS,
    );
    expect([v.checks["close.recompute"], v.recomputeOk, v.ok]).toEqual([false, false, false]);
  });

  test("bytes unavailable: level 0 from the event fields, marked unverified", async () => {
    const v = await proof.verifyBundle(
      bundle(
        [sub(null, { reason: "no trace" })],
        [market("ABOVE", [18_000_000_000n], "RESOLVED", 1, null)],
      ),
      OPTS,
    );
    expect([v.level, v.recomputeOk, v.checks["close.eventWindow"]]).toEqual([0, true, true]);
    expect(v.notes.join(" ")).toContain("unverified");
  });

  test("a GUARDIAN void is taken from the chain", async () => {
    const v = await proof.verifyBundle(
      bundle(
        [sub([mockUpdate(px())])],
        [market("ABOVE", [18_000_000_000n], "VOIDED", null, "GUARDIAN")],
      ),
      OPTS,
    );
    expect(v.markets[0]?.matches).toBe(true);
  });
});

describe("guardian sets", () => {
  test("every committed set is 1 to 19 unique addresses", () => {
    for (const [i, keys] of Object.entries(proof.GUARDIAN_SETS)) {
      expect(Number.isInteger(Number(i))).toBe(true);
      expect(keys.length).toBeGreaterThanOrEqual(1);
      expect(keys.length).toBeLessThanOrEqual(19);
      expect(new Set(keys.map((k) => k.toLowerCase())).size).toBe(keys.length);
      for (const k of keys) expect(k).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }
  });
  test("the pinned trust anchors are well formed", () => {
    expect(proof.PYTH_TRUST.sources.length).toBeGreaterThan(0);
    for (const s of proof.PYTH_TRUST.sources) {
      expect(Number.isInteger(s.chain)).toBe(true);
      expect(s.emitter).toMatch(/^0x[0-9a-f]{64}$/);
    }
    expect(["two-thirds", "majority"]).toContain(proof.PYTH_TRUST.quorum);
  });
});
