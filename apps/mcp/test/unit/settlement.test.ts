import { beforeAll, describe, expect, test } from "bun:test";
import { proof, settlement } from "@closari/core";
import type { Address, Hex } from "viem";
import { ApiFailure } from "../../src/api/client.ts";
import { ChainReader } from "../../src/chain/reader.ts";
import { getSettlement, matchesServer } from "../../src/tools/settlement.ts";
import { FACTORY, FakeChain } from "../chain-fake.ts";
import { connect, env, structured, textOf } from "../support.ts";

const CLOSE = 1_795_640_400; // 2026-11-25 16:00 ET
const ROUND = (1n << 64n) | 42n; // phase 1, aggregator round 42
const P = 19_000_000_000n; // $190.00, token terms
const REF = 18_812_000_000n;
const STRIKE = 18_800_000_000n;
const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const FEED = A(0xf1ed);

function bundle(price8 = P.toString()): proof.Bundle {
  const [lo, hi] = settlement.tieZoneBounds(STRIKE, 50);
  return {
    token: A(0x7001),
    ticker: "NVDA",
    dayId: 20782,
    date: "2026-11-25",
    createdTs: CLOSE - 32_400,
    clFeed: FEED,
    multiplierSnapshot: "1000000000000000000",
    refPrice8: REF.toString(),
    refRoundId: "0",
    tieBandBps: 50,
    closeTs: CLOSE,
    close: {
      final: true,
      dayVoid: "NONE",
      price8,
      finalKind: "settled",
      finalTx: `0x${"11".repeat(32)}` as Hex,
      finalBlock: 100,
      settler: A(0x5e),
      round: {
        roundId: ROUND.toString(),
        phase: 1,
        answer: P.toString(),
        startedAt: CLOSE - 312,
        updatedAt: CLOSE - 300,
        ageAtBellSec: 300,
      },
      after: { kind: "next", roundId: (ROUND + 1n).toString(), updatedAt: CLOSE + 600 },
      latestRoundIdAtSettle: (ROUND + 1n).toString(),
      guards: {
        corpAction: false,
        oraclePaused: false,
        answerOk: true,
        ageSec: 300,
        staleMaxSec: settlement.CL_STALE_MAX,
        jumpRatio: "1.0099", // 190.00 / 188.12, toward zero (core jumpRatio)
        refPrice8: REF.toString(),
      },
    },
    markets: [
      {
        address: A(0xa001),
        kind: "ABOVE",
        edges8: [STRIKE.toString()],
        tieZones8: [[lo.toString(), hi.toString()]],
        state: "RESOLVED",
        winner: 1,
        voidReason: null,
        voidPricesWad: [],
        settlePrice8: P.toString(),
        recomputed: null,
      },
    ],
    verification: null,
  };
}

let OFFLINE: proof.Verification;
let CHAIN: proof.Verification;
const asServer = (v: proof.BundleCheck, block: number): proof.Verification => ({
  level: v.level,
  ok: v.ok,
  checks: v.checks,
  notes: v.notes,
  recomputeOk: v.recomputeOk,
  verifier: v.verifier,
  rpc: v.rpc,
  verifiedAtBlock: block,
});

/** The feed's rounds as viem decodes getRoundData, behind the MCP's chain reader (a fake port: no network). */
function feedPort(): FakeChain {
  const port = new FakeChain();
  // [roundId, answer, startedAt, updatedAt, answeredInRound]; the close round was observed 12 s before it was written.
  const tuple = (id: bigint, at: number, started = at) =>
    [id, P, BigInt(started), BigInt(at), id] as const;
  const rounds = new Map([
    [ROUND, tuple(ROUND, CLOSE - 300, CLOSE - 312)],
    [ROUND + 1n, tuple(ROUND + 1n, CLOSE + 600)],
  ]);
  port.on(FEED, "latestRoundData", () => rounds.get(ROUND + 1n));
  port.on(FEED, "getRoundData", (args: readonly unknown[]) => {
    const id = args[0] as bigint;
    return rounds.get(id) ?? ([id, 0n, 0n, 0n, id] as const);
  });
  return port;
}
const chainReader = () => new ChainReader(feedPort(), FACTORY, 0n, () => {});

beforeAll(async () => {
  OFFLINE = asServer(await proof.verifyBundle(bundle()), 120);
  CHAIN = asServer(await proof.verifyBundle(bundle(), chainReader().proofReader()), 120);
});

const route = (b: proof.Bundle) => ({
  method: "GET" as const,
  path: "/v1/settlements/NVDA/2026-11-25",
  body: env({
    ...b,
    summary: {
      level: b.verification?.level ?? 0,
      verifyOk: b.verification?.ok ?? false,
      recomputeOk: b.verification?.recomputeOk ?? null,
      builtBlock: 120,
      rpc: b.verification?.rpc ?? "none",
    },
  }),
});
type Lv = {
  localVerification: {
    level: number | null;
    ok: boolean;
    recomputeOk: boolean | null;
    matchesServer: boolean;
    rpc: string;
  };
};
const call = (args: Record<string, unknown>) => ({
  name: "closari_get_settlement",
  arguments: args,
});

describe("closari_get_settlement (spec D13, Chainlink settlement C21)", () => {
  test("re-verifies on the record alone and matches the server", async () => {
    const s = await connect([route({ ...bundle(), verification: OFFLINE })], {
      tools: [getSettlement],
    });
    const r = await s.client.callTool(call({ ticker: "nvda", date: "2026-11-25" }));
    expect(structured<Lv>(r).localVerification).toMatchObject({
      level: 1,
      ok: true,
      recomputeOk: true,
      matchesServer: true,
      rpc: "none",
    });
    expect(
      textOf(r).startsWith(
        "NVDA settlement for 2026-11-25: final, Chainlink round 18446744073709551658; checked here at level 1 on the record alone: checks passed; outcomes recompute; matches the server.",
      ),
    ).toBe(true);
    await s.close();
  });

  test("with a chain reader it checks against the Chainlink feed (level 2)", async () => {
    const s = await connect([route({ ...bundle(), verification: CHAIN })], {
      tools: [getSettlement],
      chain: chainReader(),
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    expect(structured<Lv>(r).localVerification).toMatchObject({
      level: 2,
      ok: true,
      matchesServer: true,
      rpc: "current",
    });
    expect(textOf(r)).toContain("checked here at level 2 against the chain: checks passed");
    await s.close();
  });

  test("a tampered close price is reported as a mismatch", async () => {
    const s = await connect([route({ ...bundle("19000000001"), verification: OFFLINE })], {
      tools: [getSettlement],
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    const lv = structured<Lv>(r).localVerification;
    expect(lv.matchesServer).toBe(false);
    expect(lv.ok && lv.recomputeOk).toBe(false);
    const text = textOf(r);
    expect(text).toMatch(/(\d+ checks? failed|checks failed|outcomes do not recompute)/);
    expect(text).not.toContain("checks passed; outcomes recompute; matches");
    expect(text).toContain("does not match the server");
    await s.close();
  });

  test("a null server verification is stated", async () => {
    const s = await connect([route(bundle())], { tools: [getSettlement] });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    expect(structured<Lv>(r).localVerification.matchesServer).toBe(false);
    expect(textOf(r)).toContain("the server has no verification");
    await s.close();
  });

  test("a null recomputeOk from the server (no recompute ran) is read, not refused", async () => {
    const s = await connect(
      [route({ ...bundle(), verification: { ...OFFLINE, recomputeOk: null } })],
      { tools: [getSettlement] },
    );
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    expect(r.isError).toBeFalsy();
    const d = structured<{ data: { verification: { recomputeOk: unknown } } }>(r).data;
    expect(d.verification.recomputeOk).toBeNull();
    expect(structured<Lv>(r).localVerification.matchesServer).toBe(false);
    await s.close();
  });

  test("verify false skips the local check", async () => {
    const s = await connect([route({ ...bundle(), verification: OFFLINE })], {
      tools: [getSettlement],
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25", verify: false }));
    expect(structured<Record<string, unknown>>(r).localVerification).toBeUndefined();
    expect(textOf(r).startsWith("NVDA settlement for 2026-11-25: final, Chainlink round")).toBe(
      true,
    );
    await s.close();
  });

  test("a record the verifier cannot read gives a note, not a failure", async () => {
    const b = bundle();
    (b.close.round as { answer: string }).answer = "zz";
    const s = await connect([route(b)], { tools: [getSettlement] });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    expect(r.isError).toBeFalsy();
    await s.close();
  });
});

describe("proofReader over the port's fixed error codes", () => {
  // The close round is the feed's latest: the round after it must be absent (a revert) for level 2.
  const latestBundle = (): proof.Bundle => {
    const b = bundle();
    b.close.after = { kind: "latest" };
    b.close.latestRoundIdAtSettle = ROUND.toString();
    return b;
  };
  const port = (next: () => unknown) => {
    const p = feedPort();
    p.on(FEED, "latestRoundData", () => [
      ROUND,
      P,
      BigInt(CLOSE - 312),
      BigInt(CLOSE - 300),
      ROUND,
    ]);
    p.on(FEED, "getRoundData", (args: readonly unknown[]) =>
      args[0] === ROUND ? [ROUND, P, BigInt(CLOSE - 312), BigInt(CLOSE - 300), ROUND] : next(),
    );
    return new ChainReader(p, FACTORY, 0n, () => {}).proofReader();
  };
  test("a decoded revert is an absent round: level 2", async () => {
    const r = port(() => {
      throw new ApiFailure("SIMULATION_REVERTED", "reverted", 0, {
        error: "Error(No data present)",
      });
    });
    const v = await proof.verifyBundle(latestBundle(), r);
    expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([2, true, true]);
  });
  test("any other failure leaves the check unrun, with a note and no endpoint text", async () => {
    const r = port(() => {
      throw new ApiFailure(
        "CHAIN_UNAVAILABLE",
        "The chain could not be read through the configured RPC.",
        0,
      );
    });
    const v = await proof.verifyBundle(latestBundle(), r);
    expect([v.level, v.checks["chain.after"]]).toEqual([1, undefined]);
    expect(v.notes.join(" ")).toContain("could not be read");
    expect(v.notes.join(" ")).not.toMatch(/https?:\/\//);
  });
});

describe("matchesServer", () => {
  const local = { level: 1, ok: true, recomputeOk: true, rpc: "none" as const };
  test("compares up to the level this run could reach", () => {
    expect(matchesServer({ level: 1, ok: true, recomputeOk: true }, local)).toBe(true);
    // A level-2 or level-3 server against an offline run: level 1 is all it could reach.
    expect(matchesServer({ level: 3, ok: true, recomputeOk: true }, local)).toBe(true);
    // A level-3 server against a chain run (level 2): this server never reads at the settlement block.
    const chain = { ...local, level: 2, rpc: "current" as const };
    expect(matchesServer({ level: 3, ok: true, recomputeOk: true }, chain)).toBe(true);
    expect(matchesServer({ level: 1, ok: true, recomputeOk: true }, chain)).toBe(false);
  });
  test("recompute and overall result must agree; no server never matches", () => {
    expect(matchesServer({ level: 1, ok: true, recomputeOk: false }, local)).toBe(false);
    expect(matchesServer({ level: 1, ok: false, recomputeOk: true }, local)).toBe(false);
    expect(matchesServer(null, local)).toBe(false);
  });
});
