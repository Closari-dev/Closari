import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { proof, settlement } from "../src/index.ts";
import { flip } from "./proof-fixture.ts";

/** A real Hermes accumulator update (public data) with the 4663 guardian set. Release gate before M8 (spec §14). */
const FIXTURE = join(import.meta.dir, "fixtures", "pyth-hermes-update.json");
const have = existsSync(FIXTURE);
if (!have)
  console.warn(
    "no real Pyth update fixture (packages/core/test/fixtures/pyth-hermes-update.json): skipped",
  );

describe("a real Hermes update", () => {
  test.skipIf(!have)("verifies at level 3 against the pinned guardian set", async () => {
    const f = JSON.parse(readFileSync(FIXTURE, "utf8")) as {
      updateData: Hex[];
      pythId: Hex;
      price8: string;
      conf8: string;
      publishTime: number;
      closeTs: number;
      tier: "A" | "B" | "C";
    };
    const r = await proof.verifySubmission(
      {
        tx: `0x${"00".repeat(32)}`,
        block: 0,
        sender: "0x0000000000000000000000000000000000000000",
        tier: f.tier,
        price8: f.price8,
        conf8: f.conf8,
        publishTime: f.publishTime,
        updateFeeWei: null,
        updateData: f.updateData,
        decoded: null,
        source: "calldata",
      },
      { side: "close", anchor: f.closeTs, pythId: f.pythId, wad: 10n ** 18n },
      proof.GUARDIAN_SETS,
      "close",
    );
    expect(r.level).toBe(3);
  });
});

/** Format check on real bytes: an update Pyth accepted on chain 1, with that deployment's own trust anchors. */
const CHAIN1 = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "pyth-update-chain1.json"), "utf8"),
) as {
  guardianSetIndex: number;
  guardians: Address[];
  dataSources: proof.DataSource[];
  quorum: proof.QuorumRule;
  updateData: Hex[];
  events: { id: Hex; publishTime: number; price: string; conf: string }[];
};

describe("a real accumulator update from Pyth on chain 1", () => {
  const sets = { [CHAIN1.guardianSetIndex]: CHAIN1.guardians };
  const trust: proof.TrustAnchors = {
    sources: CHAIN1.dataSources,
    quorum: CHAIN1.quorum,
    expiry: { [CHAIN1.guardianSetIndex]: 0 },
  };
  const u0 = CHAIN1.updateData[0] as Hex;
  const check = (
    e: (typeof CHAIN1.events)[number],
    updateData: Hex[],
    t: proof.TrustAnchors = trust,
  ) => {
    const d = proof.decodeUpdateFor(updateData, e.id)?.decoded;
    const p8 = d ? settlement.to8(BigInt(d.price), BigInt(d.conf), d.expo) : null;
    return proof.verifySubmission(
      {
        tx: `0x${"00".repeat(32)}`,
        block: 0,
        sender: "0x0000000000000000000000000000000000000000",
        tier: "A",
        price8: String(p8?.price8 ?? 0n),
        conf8: String(p8?.conf8 ?? 0n),
        publishTime: e.publishTime,
        updateFeeWei: null,
        updateData,
        decoded: null,
        source: "calldata",
      },
      { side: "close", anchor: e.publishTime, pythId: e.id, wad: 10n ** 18n },
      sets,
      "close",
      t,
    );
  };

  test("parses whole, and every message matches the PriceFeedUpdate event Pyth emitted", () => {
    const parsed = proof.parseAccumulatorUpdate(u0);
    expect([parsed.major, parsed.updates.length]).toEqual([1, CHAIN1.events.length]);
    expect(parsed.vaa.guardianSetIndex).toBe(CHAIN1.guardianSetIndex);
    const root = proof.parsePayloadRoot(parsed.vaa.payload);
    for (const e of CHAIN1.events) {
      const d = proof.decodeUpdateFor([u0], e.id)?.decoded;
      expect([d?.price, d?.conf, d?.publishTime]).toEqual([e.price, e.conf, e.publishTime]);
    }
    for (const u of parsed.updates)
      expect(proof.rootMatches(proof.leafHash(u.message), u.proof, root)).toBe(true);
  });

  test("every feed verifies at level 3 under that receiver's rules", async () => {
    for (const e of CHAIN1.events) {
      const r = await check(e, [u0]);
      expect([r.level, Object.values(r.checks).every(Boolean)]).toEqual([3, true]);
    }
  });

  test("its 3 of 5 signatures are a majority, short of Wormhole's 2/3 rule", async () => {
    const r = await check(CHAIN1.events[0] as (typeof CHAIN1.events)[number], [u0], {
      ...trust,
      quorum: "two-thirds",
    });
    expect([r.level, r.checks["close.signatures"], r.checks["close.quorum"]]).toEqual([
      2,
      true,
      false,
    ]);
  });

  test("tampered real bytes fail: a message byte, a proof node, a signature, the body", async () => {
    const p = proof.parseAccumulatorUpdate(u0);
    const m0 = (p.updates[0] as proof.MerkleUpdate).message;
    const id = proof.parsePriceMessage(m0).feedId;
    const e = CHAIN1.events.find((x) => x.id === id) as (typeof CHAIN1.events)[number];
    const vaaLen = 6 + p.vaa.signatures.length * 66 + p.vaa.body.length;
    const msg0 = 10 + vaaLen + 1 + 2;
    expect((await check(e, [u0])).level).toBe(3);
    const msg = await check(e, [flip(u0, msg0 + 1 + 32 + 7)]);
    expect([msg.checks["close.price8"], msg.checks["close.merkleProof"], msg.level]).toEqual([
      true,
      false,
      1,
    ]);
    const node = await check(e, [flip(u0, msg0 + m0.length + 1 + 4)]);
    expect([node.checks["close.merkleProof"], node.level]).toEqual([false, 1]);
    const sig = await check(e, [flip(u0, 10 + 6 + 66 + 40)]);
    expect([sig.checks["close.signatures"], sig.level]).toEqual([false, 2]);
    const body = await check(e, [flip(u0, 10 + 6 + 3 * 66 + 2)]);
    expect([body.checks["close.signatures"], body.level]).toEqual([false, 2]);
  });
});
