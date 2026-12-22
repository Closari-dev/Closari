import { beforeAll, describe, expect, test } from "bun:test";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { proof, settlement } from "@closari/core";
import {
  type Address,
  CallExecutionError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  getContractError,
  type Hex,
  InternalRpcError,
  parseAbi,
  RpcRequestError,
} from "viem";
import { ApiFailure } from "../../src/api/client.ts";
import { type ChainPort, chainFailure, viemPort } from "../../src/chain/port.ts";
import { ChainReader } from "../../src/chain/reader.ts";
import {
  CHAIN_CHECK_TIMEOUT_MS,
  getSettlement,
  matchesServer,
} from "../../src/tools/settlement.ts";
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
const readerOf = (port: ChainPort) => new ChainReader(port, FACTORY, 0n, () => {});
const chainReader = () => readerOf(feedPort());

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

  test("a chain reader whose feed reads all fail: level 1, no claim of a chain check, no mismatch", async () => {
    const port = feedPort();
    const down = () => {
      throw new ApiFailure(
        "CHAIN_UNAVAILABLE",
        "The chain could not be read through the configured RPC.",
        0,
      );
    };
    port.on(FEED, "latestRoundData", down);
    port.on(FEED, "getRoundData", down);
    const s = await connect([route({ ...bundle(), verification: CHAIN })], {
      tools: [getSettlement],
      chain: new ChainReader(port, FACTORY, 0n, () => {}),
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    const lv = structured<Lv & { localVerification: { chainRead: boolean } }>(r).localVerification;
    expect([lv.level, lv.rpc, lv.chainRead, lv.matchesServer]).toEqual([1, "current", false, true]);
    const text = textOf(r);
    expect(text).toContain(
      "checked here at level 1 on the record alone (the Chainlink feed could not be read here, so the chain checks did not run)",
    );
    expect(text).not.toContain("against the chain");
    expect(text).toContain("matches the server");
    await s.close();
  });

  test("an RPC behind the settlement block: no chain check, and the text says why", async () => {
    const port = feedPort();
    port.head = { number: 99n, timestamp: CLOSE }; // the day settled in block 100
    const s = await connect([route({ ...bundle(), verification: CHAIN })], {
      tools: [getSettlement],
      chain: readerOf(port),
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    const lv = structured<Lv>(r).localVerification;
    expect([lv.level, lv.ok, lv.rpc, lv.matchesServer]).toEqual([1, true, "none", true]);
    expect(textOf(r)).toContain(
      "checked here at level 1 on the record alone (the configured RPC is behind the settlement block, so the chain checks did not run): checks passed; outcomes recompute; matches the server.",
    );
    expect(port.readCalls).toHaveLength(0);
    await s.close();
  });

  test("an RPC that does not answer for its latest block: the feed could not be read", async () => {
    const port = feedPort();
    port.fail = () => new ApiFailure("CHAIN_UNAVAILABLE", "The chain could not be read.", 0);
    const s = await connect([route({ ...bundle(), verification: CHAIN })], {
      tools: [getSettlement],
      chain: readerOf(port),
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    const lv = structured<Lv>(r).localVerification;
    expect([lv.level, lv.ok, lv.rpc, lv.matchesServer]).toEqual([1, true, "none", true]);
    expect(textOf(r)).toContain(
      "checked here at level 1 on the record alone (the Chainlink feed could not be read here, so the chain checks did not run)",
    );
    await s.close();
  });

  test("an RPC that accepts connections and never answers: the record's own result within seconds", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((c) => {
      sockets.add(c);
      c.on("error", () => {});
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const s = await connect([route({ ...bundle(), verification: CHAIN })], {
        tools: [getSettlement],
        chain: readerOf(viemPort(url)),
      });
      const started = Date.now();
      const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
      const ms = Date.now() - started;
      expect(sockets.size).toBeGreaterThan(0);
      expect(ms).toBeGreaterThanOrEqual(CHAIN_CHECK_TIMEOUT_MS - 100);
      expect(ms).toBeLessThan(CHAIN_CHECK_TIMEOUT_MS + 3_000);
      const lv = structured<Lv & { localVerification: { notes: string[] } }>(r).localVerification;
      expect([lv.level, lv.ok, lv.matchesServer]).toEqual([1, true, true]);
      expect(textOf(r)).toContain(
        "checked here at level 1 on the record alone (the Chainlink feed could not be read here, so the chain checks did not run): checks passed",
      );
      expect(lv.notes.join(" ")).toContain("no answer within 5 s");
      expect(JSON.stringify(r)).not.toContain(url);
      await s.close();
    } finally {
      for (const c of sockets) c.destroy();
      server.close();
    }
  }, 60_000);

  test("the cap covers the whole chain part, and a check that failed before it stays failed", async () => {
    const port = feedPort();
    // The feed holds another answer for the close round; every read after that one hangs.
    port.on(FEED, "getRoundData", (args: readonly unknown[]) =>
      args[0] === ROUND
        ? [ROUND, P + 1n, BigInt(CLOSE - 312), BigInt(CLOSE - 300), ROUND]
        : new Promise(() => {}),
    );
    port.on(FEED, "latestRoundData", () => new Promise(() => {}));
    const s = await connect([route({ ...bundle(), verification: CHAIN })], {
      tools: [getSettlement],
      chain: readerOf(port),
    });
    const started = Date.now();
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    expect(Date.now() - started).toBeLessThan(CHAIN_CHECK_TIMEOUT_MS + 3_000);
    const lv = structured<Lv>(r).localVerification;
    expect([lv.level, lv.ok, lv.matchesServer]).toEqual([1, false, false]);
    expect(textOf(r)).toContain(
      "checked here at level 1 against the chain: 1 check failed; outcomes recompute; does not match the server.",
    );
    await s.close();
  }, 60_000);

  test("a failed check on the server that this run cannot reach is said, never 'matches the server'", async () => {
    // The server's chain check failed (level 1); this run has the record alone.
    const chainFailed = {
      ...CHAIN,
      level: 1 as const,
      ok: false,
      checks: { ...CHAIN.checks, "chain.after": false },
    };
    // The server's check at the settlement block failed (level 2, recompute included); this run reads the feed now.
    const archiveFailed = {
      ...CHAIN,
      ok: false,
      recomputeOk: false,
      rpc: "archive" as const,
      checks: { ...CHAIN.checks, "archive.latest": true, "archive.token": false },
    };
    for (const [verification, chain, level] of [
      [chainFailed, undefined, 1],
      [archiveFailed, chainReader(), 2],
      [archiveFailed, undefined, 1],
    ] as const) {
      const s = await connect([route({ ...bundle(), verification })], {
        tools: [getSettlement],
        chain,
      });
      const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
      const lv = structured<Lv>(r).localVerification;
      expect([lv.level, lv.ok, lv.matchesServer]).toEqual([level, true, false]);
      expect(textOf(r)).toContain(
        "checks passed; outcomes recompute; the server reports a failed check that did not run here.",
      );
      expect(textOf(r)).not.toContain("matches the server");
      await s.close();
    }
  });

  test("an expired day with a chain reader: nothing is read, and the text says on the record alone", async () => {
    const b = bundle();
    b.close = {
      ...b.close,
      finalKind: "expired",
      dayVoid: "NO_PRICE",
      price8: "0",
      round: null,
      after: null,
      guards: null,
      latestRoundIdAtSettle: null,
    };
    b.markets = b.markets.map((m) => ({
      ...m,
      state: "VOIDED" as const,
      winner: null,
      voidReason: "NO_PRICE" as const,
      settlePrice8: null,
    }));
    const v = asServer(await proof.verifyBundle(b), 120);
    const s = await connect([route({ ...b, verification: v })], {
      tools: [getSettlement],
      chain: chainReader(),
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    const lv = structured<Lv>(r).localVerification;
    expect([lv.level, lv.rpc, lv.matchesServer]).toEqual([1, "none", true]);
    expect(textOf(r)).toContain("checked here at level 1 on the record alone: checks passed");
    await s.close();
  });

  test("a pause void below level 3 carries the caveat: the flag is the record's word", async () => {
    const b = bundle();
    b.close = {
      ...b.close,
      dayVoid: "ORACLE_PAUSED",
      guards: { ...(b.close.guards as proof.Guards), oraclePaused: true },
    };
    b.markets = b.markets.map((m) => ({
      ...m,
      state: "VOIDED" as const,
      winner: null,
      voidReason: "ORACLE_PAUSED" as const,
      settlePrice8: null,
    }));
    const v = asServer(await proof.verifyBundle(b, chainReader().proofReader()), 120);
    for (const [chain, where] of [
      [undefined, "level 1 on the record alone"],
      [chainReader(), "level 2 against the chain"],
    ] as const) {
      const s = await connect([route({ ...b, verification: v })], {
        tools: [getSettlement],
        chain,
      });
      const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
      const text = textOf(r);
      expect(text).toContain(
        `checked here at ${where}: checks passed; this record says that an oracle pause voided the day, which only level 3 reads from the chain; matches the server.`,
      );
      expect(text).not.toContain("outcomes recompute");
      await s.close();
    }
  });

  test("while every market still trades, no outcome is said to recompute", async () => {
    const b = bundle();
    b.markets = b.markets.map((m) => ({
      ...m,
      state: "TRADING" as const,
      winner: null,
      settlePrice8: null,
    }));
    const v = asServer(await proof.verifyBundle(b), 120);
    const s = await connect([route({ ...b, verification: v })], { tools: [getSettlement] });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    expect(textOf(r)).toContain("checks passed; no market is final yet; matches the server.");
    await s.close();
  });

  test("one guardian void changes nothing about that while another market still trades", async () => {
    const b = bundle();
    const [m] = b.markets as [proof.BundleMarket];
    const open = { ...m, winner: null, settlePrice8: null };
    b.markets = [
      { ...open, state: "VOIDED", voidReason: "GUARDIAN" },
      { ...open, address: A(0x7777), state: "TRADING", voidReason: null },
    ];
    const said = async () => {
      const v = asServer(await proof.verifyBundle(b), 120);
      const s = await connect([route({ ...b, verification: v })], { tools: [getSettlement] });
      const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
      await s.close();
      return textOf(r);
    };
    expect(await said()).toContain("checks passed; no market is final yet;");
    // A guardian voided every market of the day: that is final.
    b.markets = b.markets.slice(0, 1);
    expect(await said()).toContain("checks passed; outcomes recompute;");
  });

  test("an incomplete record gives its reason, not a bad-response error", async () => {
    const stub = {
      incomplete: true,
      reason: "no DayListed row is indexed for the day",
      token: A(0x7001),
      ticker: "NVDA",
      dayId: 20782,
      date: "2026-11-25",
      verification: { ...OFFLINE, level: 0, ok: false, checks: {}, recomputeOk: null },
      summary: { level: 0, verifyOk: false, recomputeOk: null, builtBlock: 120, rpc: "none" },
    };
    const s = await connect(
      [{ method: "GET" as const, path: "/v1/settlements/NVDA/2026-11-25", body: env(stub) }],
      { tools: [getSettlement] },
    );
    for (const verify of [true, false]) {
      const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25", verify }));
      expect(r.isError).toBeFalsy();
      expect(textOf(r)).toContain(
        "NVDA settlement for 2026-11-25: the server's record is incomplete (no DayListed row is indexed for the day), so there is nothing to check here.",
      );
      expect(structured<Partial<Lv>>(r).localVerification).toBeUndefined();
    }
    await s.close();
  });

  test("a record that fails on the record alone is not read from the feed", async () => {
    const s = await connect([route({ ...bundle("19000000001"), verification: CHAIN })], {
      tools: [getSettlement],
      chain: chainReader(),
    });
    const r = await s.client.callTool(call({ ticker: "NVDA", date: "2026-11-25" }));
    const lv = structured<Lv>(r).localVerification;
    expect([lv.level, lv.rpc, lv.matchesServer]).toEqual([0, "none", false]);
    expect(textOf(r)).not.toContain("against the chain");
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
  const FEED_ABI = parseAbi([
    "function getRoundData(uint80) view returns (uint80, int256, uint256, uint256, uint80)",
  ]);
  const call = { abi: FEED_ABI, functionName: "getRoundData", args: [ROUND + 1n] } as const;
  test("a genuine revert, through chainFailure, is an absent round: level 2", async () => {
    // What viem throws for an aggregator's "No data present" revert, as the real port sees it.
    const revert = new ContractFunctionExecutionError(
      new ContractFunctionRevertedError({
        ...call,
        message: "execution reverted: No data present",
      }),
      { ...call, contractAddress: FEED },
    );
    const f = chainFailure(revert);
    expect([f.code, f.details?.absent]).toEqual(["SIMULATION_REVERTED", true]);
    const v = await proof.verifyBundle(
      latestBundle(),
      port(() => {
        throw f;
      }),
    );
    expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([2, true, true]);
  });
  test("a node's gas cap, which viem reports as a revert with a reason, is a failed read", async () => {
    // eth_call answered -32603 "gas required exceeds allowance": viem's getContractError makes it a
    // ContractFunctionRevertedError. core's isRevert refuses it, so it is the chain that could not be read.
    const rpc = new RpcRequestError({
      body: { method: "eth_call" },
      error: { code: -32603, message: "gas required exceeds allowance (0)" },
      url: "http://127.0.0.1:1",
    });
    const gas = getContractError(new CallExecutionError(new InternalRpcError(rpc), {}), {
      ...call,
      address: FEED,
    });
    const f = chainFailure(gas);
    expect([f.code, f.details]).toEqual(["CHAIN_UNAVAILABLE", undefined]);
    const v = await proof.verifyBundle(
      latestBundle(),
      port(() => {
        throw f;
      }),
    );
    expect([v.level, v.checks["chain.after"]]).toEqual([1, undefined]);
    expect(v.notes.join(" ")).toContain("could not be read");
  });
  test("a node-state failure, which viem also reports as a revert with a reason, is a failed read", async () => {
    const rpc = new RpcRequestError({
      body: { method: "eth_call" },
      error: { code: -32603, message: "header for hash not found" },
      url: "http://127.0.0.1:1",
    });
    const node = getContractError(new CallExecutionError(new InternalRpcError(rpc), {}), {
      ...call,
      address: FEED,
    });
    const f = chainFailure(node);
    expect([f.code, f.details]).toEqual(["CHAIN_UNAVAILABLE", undefined]);
    const v = await proof.verifyBundle(
      latestBundle(),
      port(() => {
        throw f;
      }),
    );
    expect([v.level, v.checks["chain.after"]]).toEqual([1, undefined]);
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
    // A higher level here than on the server, with both sides passing, agrees.
    expect(matchesServer({ level: 1, ok: true, recomputeOk: true }, chain)).toBe(true);
  });
  test("a chain run whose reads failed reaches level 1 only; a chain check that ran and failed reaches 2", () => {
    const unread = { level: 1, ok: true, recomputeOk: true, rpc: "current" as const, checks: {} };
    expect(matchesServer({ level: 2, ok: true, recomputeOk: true }, unread)).toBe(true);
    const failed = { ...unread, ok: false, checks: { "chain.after": false } };
    expect(matchesServer({ level: 2, ok: true, recomputeOk: true }, failed)).toBe(false);
  });
  test("recompute and overall result must agree; no server never matches", () => {
    expect(matchesServer({ level: 1, ok: true, recomputeOk: false }, local)).toBe(false);
    expect(matchesServer({ level: 1, ok: false, recomputeOk: true }, local)).toBe(false);
    // The server's failed check at the settlement block is above this run's reach: still not a match.
    expect(matchesServer({ level: 2, ok: false, recomputeOk: true }, local)).toBe(false);
    expect(matchesServer(null, local)).toBe(false);
  });
});
