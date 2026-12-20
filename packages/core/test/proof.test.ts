import { describe, expect, test } from "bun:test";
import type { Address, Hex } from "viem";
import { keccak256, toHex } from "viem";
import { calendar, proof } from "../src/index.ts";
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
  expiry: { 4: 0 },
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
      diffBps: "0",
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
    expect([v.ok, v.checks["close.updateBytes"]]).toEqual([false, false]);
    expect(v.notes.join(" ")).toContain("unverified");
  });

  test("open bytes unavailable also fail ok (the open has no event window check)", async () => {
    const b = bundle([sub([mockUpdate(px())])], []);
    const open: proof.SideResult = {
      ...b.close,
      price8: "18800000000",
      submissions: [sub(null, { price8: "18800000000", publishTime: null, reason: "no trace" })],
    };
    const v = await proof.verifyBundle({ ...b, open }, OPTS);
    expect([v.ok, v.checks["open.updateBytes"], v.checks["close.updateBytes"]]).toEqual([
      false,
      false,
      undefined,
    ]);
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
  test("every committed set lists exactly the key count it declares, at least 1, unique", () => {
    expect(proof.pinnedFileErrors(proof.PINNED)).toEqual([]);
    for (const [i, s] of Object.entries(proof.PINNED.sets)) {
      expect(s.count).toBeGreaterThanOrEqual(1);
      expect(s.keys.length).toBe(s.count);
      expect(proof.GUARDIAN_SETS[Number(i)]?.length).toBe(s.count);
      expect(proof.GUARDIAN_EXPIRY[Number(i)]).toBe(s.expirationTime);
    }
  });
  test("a truncated or empty set is reported", () => {
    const keys = GUARDIANS.slice(0, 18);
    const bad: proof.PinnedFile = {
      sets: {
        "4": { keys, count: 19, expirationTime: 0 },
        "5": { keys: [], count: 0, expirationTime: 0 },
        "6": { keys: [keys[0] as string, keys[0] as string], count: 2, expirationTime: -1 },
      },
    };
    const errors = proof.pinnedFileErrors(bad).join(" | ");
    expect(errors).toContain("set 4: 18 keys listed, 19 declared");
    expect(errors).toContain("set 5: count 0 is below 1");
    expect(errors).toContain("set 6: repeated key");
    expect(errors).toContain("set 6: expirationTime -1");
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

describe("guardian-set expiry", () => {
  const at = (expiry: number) => ({ sets: SETS, trust: { ...TRUST, expiry: { 4: expiry } } });
  test("a set that expired before the publish time stops at level 2", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), at(CLOSE - 1));
    expect([v.level, v.ok, v.checks["close.guardianSetExpiry"]]).toEqual([2, false, false]);
    expect(v.checks["close.signatures"]).toBeUndefined();
    expect(v.notes.join(" ")).toContain("expired");
  });
  test("a set that expires at or after the publish time, or never (0), still reaches level 3", async () => {
    const [u0] = await signed();
    for (const e of [CLOSE, CLOSE + 86_400, 0]) {
      const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), at(e));
      expect([v.level, v.ok, v.checks["close.guardianSetExpiry"]]).toEqual([3, true, true]);
    }
  });
});

describe("trust anchors without an expiry map", () => {
  test("fall back to the pinned expiries; a set with no entry fails and stops at level 2", async () => {
    const [u0] = await signed();
    const { expiry: _e, ...noExpiry } = TRUST;
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), {
      sets: SETS,
      trust: noExpiry,
    });
    expect([v.level, v.ok, v.checks["close.guardianSetExpiry"]]).toEqual([2, false, false]);
    expect(v.notes.join(" ")).toContain("no expiry pinned");
  });
});

describe("more signature tampering", () => {
  const SIG0 = 16;
  test("a signature index outside the set breaks the signatures", async () => {
    const [u0] = await signed();
    const v = await proof.verifyBundle(
      bundle([sub([setByte(u0 as Hex, SIG0 + 18 * 66, 19)])], []),
      OPTS,
    );
    expect([v.checks["close.signatures"], v.level]).toEqual([false, 2]);
  });
  test("a guardian-set index switched to another pinned set breaks the signatures", async () => {
    const others = Array.from({ length: 19 }, (_, i) => A(0xbeef00 + i));
    const [u0] = await signed();
    const switched = setByte(u0 as Hex, 10 + 4, 3); // VAA guardian-set index 4 → 3 (not signed)
    const v = await proof.verifyBundle(bundle([sub([switched])], []), {
      sets: { 3: others, 4: GUARDIANS },
      trust: { ...TRUST, expiry: { 3: 0, 4: 0 } },
    });
    expect([v.checks["close.guardianSet"], v.checks["close.signatures"], v.level]).toEqual([
      true,
      false,
      2,
    ]);
  });
  test("valid signatures in descending order fail on their own", async () => {
    const order = [1, 0, ...Array.from({ length: 17 }, (_, i) => i + 2)];
    const [u0] = await signed({ signers: order });
    const v = await proof.verifyBundle(bundle([sub([u0 as Hex])], []), OPTS);
    expect([v.checks["close.signatures"], v.level]).toEqual([false, 2]);
  });
});

describe("window anchors come from the calendar", () => {
  test("a close time that disagrees with the calendar fails the anchors and uses the calendar's", async () => {
    const u0 = mockUpdate(px({ publishTime: CLOSE + 3_600, prevPublishTime: CLOSE }));
    const b = bundle([sub([u0], { publishTime: CLOSE + 3_600 })], [], { closeTs: CLOSE + 3_600 });
    const v = await proof.verifyBundle(
      { ...b, close: { ...b.close, publishTime: CLOSE + 3_600 } },
      OPTS,
    );
    expect([v.checks["bundle.anchors"], v.checks["close.tierWindow"], v.ok]).toEqual([
      false,
      false,
      false,
    ]);
  });
  test("an early close (13:00 ET) anchors the close window", async () => {
    const s = calendar.sessionFor("2026-11-27") as calendar.Session;
    expect(s.early).toBe(true);
    const u0 = mockUpdate(px({ publishTime: s.closeTs, prevPublishTime: s.closeTs - 1 }));
    const day = { date: "2026-11-27", dayId: s.dayId, openTs: s.openTs };
    const good = bundle([sub([u0], { publishTime: s.closeTs })], [], {
      ...day,
      closeTs: s.closeTs,
    });
    const v = await proof.verifyBundle(good, OPTS);
    expect([v.checks["bundle.anchors"], v.level, v.ok]).toEqual([true, 1, true]);
    const late = mockUpdate(px({ publishTime: s.closeTs + 10_800, prevPublishTime: s.closeTs }));
    const claimed = bundle([sub([late], { publishTime: s.closeTs + 10_800 })], [], {
      ...day,
      closeTs: s.closeTs + 10_800,
    });
    const w = await proof.verifyBundle(claimed, OPTS);
    expect([w.checks["bundle.anchors"], w.checks["close.tierWindow"], w.ok]).toEqual([
      false,
      false,
      false,
    ]);
  });
  test("a date with no session fails the anchors", async () => {
    const v = await proof.verifyBundle(
      bundle([sub([mockUpdate(px())])], [], { date: "2026-11-26" }),
      OPTS,
    );
    expect([v.checks["bundle.anchors"], v.ok]).toEqual([false, false]);
  });
});

describe("a day nobody priced (voidExpired)", () => {
  const expired = (o: Partial<proof.SideResult> = {}) => {
    const b = bundle([], [market("ABOVE", [P], "VOIDED", null, "NO_PRICE")]);
    return {
      ...b,
      close: {
        ...b.close,
        tier: "NONE" as const,
        price8: null,
        conf8: null,
        dayVoid: "NO_PRICE" as const,
        publishTime: null,
        ...o,
      },
    };
  };
  test("null prices verify and recompute: the day is void", async () => {
    const v = await proof.verifyBundle(expired(), OPTS);
    expect([v.recomputeOk, v.markets[0]?.matches]).toEqual([true, true]);
  });
  test("voidNoOpen: a final open with no submissions and null prices verifies, UPDOWN voids NO_OPEN", async () => {
    const b = bundle(
      [sub([mockUpdate(px())])],
      [
        market("ABOVE", [18_000_000_000n], "RESOLVED", 1, null),
        { ...market("UPDOWN", [], "VOIDED", null, "NO_OPEN"), settlePrice8: null },
      ],
    );
    const open: proof.SideResult = {
      ...b.close,
      tier: "NONE",
      price8: null,
      conf8: null,
      publishTime: null,
      dayVoid: "NO_OPEN",
      submissions: [],
    };
    const v = await proof.verifyBundle({ ...b, open }, OPTS);
    expect([v.recomputeOk, v.markets.map((m) => m.matches), v.ok, v.level]).toEqual([
      true,
      [true, true],
      true,
      1,
    ]);
  });
  test("a null price on a day that is not NO_PRICE is malformed", async () => {
    const b = expired({ dayVoid: "NONE", tier: "A" });
    const v = await proof.verifyBundle(b, OPTS);
    expect([v.ok, v.notes.join(" ").includes("price8")]).toEqual([false, true]);
  });
});

describe("malformed bundles fail, never throw", () => {
  const cases: [string, (b: proof.Bundle) => proof.Bundle, string][] = [
    [
      "an unknown submission tier",
      (b) => ({
        ...b,
        close: { ...b.close, submissions: [sub([mockUpdate(px())], { tier: "Z" as never })] },
      }),
      "tier",
    ],
    [
      "a non-numeric price8",
      (b) => ({
        ...b,
        close: { ...b.close, submissions: [sub([mockUpdate(px())], { price8: "19e9" })] },
      }),
      "price8",
    ],
    ["a non-numeric scale", (b) => ({ ...b, multiplierSnapshot: "1e18" }), "multiplierSnapshot"],
    [
      "a non-numeric edge",
      (b) => ({
        ...b,
        markets: [{ ...market("ABOVE", [P], "VOIDED", null, "TIE_ZONE"), edges8: ["x"] }],
      }),
      "edges8",
    ],
    [
      "an unknown void reason",
      (b) => ({ ...b, close: { ...b.close, dayVoid: "LATE" as never } }),
      "dayVoid",
    ],
    [
      "an unknown market kind",
      (b) => ({
        ...b,
        markets: [{ ...market("ABOVE", [P], "VOIDED", null, "TIE_ZONE"), kind: "BELOW" as never }],
      }),
      "kind",
    ],
    [
      "non-hex update bytes",
      (b) => ({ ...b, close: { ...b.close, submissions: [sub(["0xzz" as Hex])] } }),
      "updateData",
    ],
    ["a missing close", (b) => ({ ...b, close: undefined as never }), "close"],
    [
      "a null submission",
      (b) => ({ ...b, close: { ...b.close, submissions: [null as never] } }),
      "submissions[0]",
    ],
    [
      "a null open submission",
      (b) => ({
        ...b,
        open: { ...b.close, submissions: [null as never] },
      }),
      "submissions[0]",
    ],
    ["a null market", (b) => ({ ...b, markets: [null as never] }), "markets[0]"],
  ];
  for (const [name, edit, reason] of cases)
    test(name, async () => {
      const v = await proof.verifyBundle(edit(bundle([sub([mockUpdate(px())])], [])), OPTS);
      expect([v.ok, v.recomputeOk]).toEqual([false, null]);
      expect(v.notes.join(" ")).toContain(reason);
    });
});

test("a date beyond the calendar tables fails the anchors, with the reason", async () => {
  const v = await proof.verifyBundle(
    bundle([sub([mockUpdate(px())])], [], { date: "2031-01-02" }),
    OPTS,
  );
  expect([v.checks["bundle.anchors"], v.ok]).toEqual([false, false]);
  expect(v.notes.join(" ")).toContain("beyond");
});

describe("malformed bundles and the trust fingerprint", () => {
  test("a malformed bundle is not ok and has recomputeOk null (nothing was recomputed)", async () => {
    const v = await proof.verifyBundle({} as never, OPTS);
    expect([v.ok, v.level, v.recomputeOk]).toEqual([false, 0, null]);
  });

  test("the fingerprint changes with the guardian sets, sources, quorum and expiry, and not with key case", () => {
    const f = (s: Record<number, Address[]> = SETS, t = TRUST) => proof.trustFingerprint(s, t);
    expect(f()).toBe(f());
    expect(f({ 4: GUARDIANS.map((a) => a.toLowerCase() as Address) })).toBe(f());
    expect(f({ ...SETS, 5: GUARDIANS })).not.toBe(f());
    expect(
      f(SETS, { ...TRUST, quorum: TRUST.quorum === "majority" ? "two-thirds" : "majority" }),
    ).not.toBe(f());
    expect(f(SETS, { ...TRUST, expiry: { 4: 99 } })).not.toBe(f());
    expect(f(SETS, { ...TRUST, sources: [] })).not.toBe(f());
  });
});
