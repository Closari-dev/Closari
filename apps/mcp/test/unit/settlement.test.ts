import { describe, expect, test } from "bun:test";
import type { proof } from "@closari/core";
import type { Address, Hex } from "viem";
import { keccak256, toHex } from "viem";
import { mockUpdate } from "../../../../packages/core/test/proof-fixture.ts";
import { getSettlement } from "../../src/tools/settlement.ts";
import { connect, env, structured, textOf } from "../support.ts";

const FEED = keccak256(toHex("local:NVDA"));
const CLOSE = 1_795_640_400;
const P = 19_000_000_000n;
const C = 9_000_000n;
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;

function bundle(price8 = P.toString()): proof.Bundle {
  const u = mockUpdate({
    feedId: FEED,
    price: P,
    conf: C,
    expo: -8,
    publishTime: CLOSE,
    prevPublishTime: CLOSE - 1,
  });
  return {
    token: A(0x7001),
    ticker: "NVDA",
    dayId: 20782,
    date: "2026-11-25",
    pythId: FEED,
    clFeed: A(0xc1),
    multiplierSnapshot: "1000000000000000000",
    refPrice8: "18812000000",
    openTs: CLOSE - 23_400,
    closeTs: CLOSE,
    close: {
      final: true,
      tier: "A",
      price8,
      conf8: C.toString(),
      publishTime: CLOSE,
      firstSubmitTs: CLOSE + 5,
      dayVoid: "NONE",
      finalKind: "tierA",
      finalTx: null,
      submissions: [
        {
          tx: `0x${"11".repeat(32)}` as Hex,
          block: 100,
          sender: A(0x5e),
          tier: "A",
          price8,
          conf8: C.toString(),
          publishTime: CLOSE,
          updateFeeWei: "1",
          updateData: [u],
          decoded: null,
          source: "calldata",
        },
      ],
    },
    crossCheck: {
      available: true,
      roundId: "1",
      answer8: P.toString(),
      updatedAt: CLOSE - 30,
      fresh: true,
      diffBps: null, // a number before M5a, a decimal string after: null types under both
    },
    open: null,
    markets: [
      {
        address: A(0xa001),
        kind: "ABOVE",
        edges8: ["18800000000"],
        state: "RESOLVED",
        winner: 1,
        voidReason: null,
        voidPricesWad: [],
        settlePrice8: P.toString(),
        recomputed: null,
      },
    ],
    verification: {
      level: 1,
      ok: true,
      checks: {},
      notes: [],
      recomputeOk: true,
      verifier: "core-proof-1",
      verifiedAtBlock: 120,
    },
  };
}
const route = (b: proof.Bundle) => ({
  method: "GET" as const,
  path: "/v1/settlements/NVDA/2026-11-25",
  body: env({
    ...b,
    summary: {
      level: 1,
      verifyOk: true,
      recomputeOk: true,
      bytesUnavailable: false,
      builtBlock: 120,
    },
  }),
});
type Lv = {
  localVerification: {
    level: number | null;
    ok: boolean;
    recomputeOk: boolean | null;
    matchesServer: boolean;
  };
};

describe("closari_get_settlement (spec D13)", () => {
  test("re-verifies locally and matches the server", async () => {
    const s = await connect([route(bundle())], { tools: [getSettlement] });
    const r = await s.client.callTool({
      name: "closari_get_settlement",
      arguments: { ticker: "nvda", date: "2026-11-25" },
    });
    expect(structured<Lv>(r).localVerification).toMatchObject({
      level: 1,
      ok: true,
      recomputeOk: true,
      matchesServer: true,
    });
    expect(
      textOf(r).startsWith(
        "NVDA settlement for 2026-11-25: tier A, final; checked here at level 1: checks passed; outcomes recompute; matches the server.",
      ),
    ).toBe(true);
    await s.close();
  });
  test("a tampered close price is reported as a mismatch", async () => {
    const s = await connect([route(bundle("19000000001"))], { tools: [getSettlement] });
    const r = await s.client.callTool({
      name: "closari_get_settlement",
      arguments: { ticker: "NVDA", date: "2026-11-25" },
    });
    const lv = structured<Lv>(r).localVerification;
    expect(lv.matchesServer).toBe(false);
    expect(lv.ok && lv.recomputeOk).toBe(false);
    const text = textOf(r);
    expect(text).toContain("check");
    expect(text).toMatch(/(\d+ checks? failed|checks failed|outcomes do not recompute)/);
    expect(text).not.toContain("checks passed; outcomes recompute; matches");
    expect(text).toContain("does not match the server");
    await s.close();
  });
  test("a null server verification is stated", async () => {
    const s = await connect([route({ ...bundle(), verification: null })], {
      tools: [getSettlement],
    });
    const r = await s.client.callTool({
      name: "closari_get_settlement",
      arguments: { ticker: "NVDA", date: "2026-11-25" },
    });
    expect(structured<Lv>(r).localVerification.matchesServer).toBe(false);
    expect(textOf(r)).toContain("the server has no verification");
    await s.close();
  });
  test("a null recomputeOk from the server (no recompute ran) is read, not refused", async () => {
    const b = bundle();
    const s = await connect(
      [
        {
          ...route(b),
          body: env({
            ...b,
            verification: { ...b.verification, recomputeOk: null },
            summary: {
              level: 1,
              verifyOk: true,
              recomputeOk: null,
              bytesUnavailable: false,
              builtBlock: 120,
            },
          }),
        },
      ],
      { tools: [getSettlement] },
    );
    const r = await s.client.callTool({
      name: "closari_get_settlement",
      arguments: { ticker: "NVDA", date: "2026-11-25" },
    });
    expect(r.isError).toBeFalsy();
    const d = structured<{ data: { verification: { recomputeOk: unknown } } }>(r).data;
    expect(d.verification.recomputeOk).toBeNull();
    expect(structured<Lv>(r).localVerification.matchesServer).toBe(false);
    await s.close();
  });
  test("verify false skips the local check", async () => {
    const s = await connect([route(bundle())], { tools: [getSettlement] });
    const r = await s.client.callTool({
      name: "closari_get_settlement",
      arguments: { ticker: "NVDA", date: "2026-11-25", verify: false },
    });
    expect(structured<Record<string, unknown>>(r).localVerification).toBeUndefined();
    await s.close();
  });
  test("a bundle the verifier cannot read gives a note, not a failure", async () => {
    const b = bundle();
    (b.close.submissions[0] as { updateData: unknown }).updateData = ["0xzz"];
    const s = await connect([route(b)], { tools: [getSettlement] });
    const r = await s.client.callTool({
      name: "closari_get_settlement",
      arguments: { ticker: "NVDA", date: "2026-11-25" },
    });
    expect(r.isError).toBeFalsy();
    await s.close();
  });
});
