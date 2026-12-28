import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import { SCHEMA_VERSION } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { SCENARIO as S, seedFull } from "@closari/indexer/testing";
import type { PublicClient } from "viem";
import { createApp } from "../../src/app.ts";
import { checkSchema } from "../../src/deps.ts";
import { call, stubChain, testDeps, trpcGet, trpcPost } from "../support.ts";

const INTENT = `0x${"ab".repeat(32)}`;

describe.skipIf(noPg())("API reads over the scenario day", () => {
  let t: TestDb;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    t = await freshDatabase();
    await seedFull(t);
    // A stored intent for trades.intent (GET /v1/intents/:intentId).
    await t.sql`insert into trade_intents (intent_id, owner, market, mode, intent, expires_at)
      values (decode(${INTENT.slice(2)}, 'hex'), decode(${S.bob.slice(2)}, 'hex'), decode(${S.m0.slice(2)}, 'hex'),
              'eip3009', ${JSON.stringify({ deadline: "1795700000" })}::jsonb, now() + interval '1 hour')`;
    app = createApp(testDeps(t.sql));
  });
  afterAll(async () => {
    await t?.drop();
  });
  const json = async (r: Response | Promise<Response>) =>
    (await r).json() as Promise<Record<string, unknown>>;

  test("tRPC and REST give identical bodies for every read endpoint", async () => {
    const cases: [string, string, Record<string, unknown>, "GET" | "POST"][] = [
      [
        "/v1/calendar?from=2026-11-25&to=2026-11-27",
        "calendar.range",
        { from: "2026-11-25", to: "2026-11-27" },
        "GET",
      ],
      ["/v1/markets?date=2026-11-25", "markets.list", { date: "2026-11-25" }, "GET"],
      [`/v1/markets/${S.m0}`, "markets.get", { address: S.m0 }, "GET"],
      [
        `/v1/markets/${S.m0}/history?interval=trade&from=0`,
        "markets.history",
        { address: S.m0, interval: "trade", from: 0 },
        "GET",
      ],
      [`/v1/markets/${S.m0}/trades`, "markets.trades", { address: S.m0 }, "GET"],
      [`/v1/positions/${S.bob}`, "positions.get", { account: S.bob }, "GET"],
      [`/v1/accounts/${S.alice}`, "accounts.get", { account: S.alice }, "GET"],
      ["/v1/claims/build", "claims.build", { account: S.bob }, "POST"],
      ["/v1/pool", "pool.get", {}, "GET"],
      [`/v1/builders/${S.builder}`, "builders.get", { address: S.builder }, "GET"],
      [
        "/v1/settlements/nvda/2026-11-25",
        "settlements.get",
        { ticker: "nvda", date: "2026-11-25" },
        "GET",
      ],
      ["/v1/status", "status.get", {}, "GET"],
      [`/v1/intents/${INTENT}`, "trades.intent", { intentId: INTENT }, "GET"],
      ["/v1/stats", "stats.get", {}, "GET"],
    ];
    for (const [rest, name, input, method] of cases) {
      const r = await call(
        app,
        rest,
        method === "POST"
          ? {
              method,
              headers: { "content-type": "application/json" },
              body: JSON.stringify(input),
            }
          : {},
      );
      expect([name, r.status]).toEqual([name, 200]);
      const body = await r.json();
      const tr = (await (method === "POST"
        ? trpcPost(app, name, input)
        : trpcGet(app, name, input)
      ).then((x) => x.json())) as { result: { data: unknown } };
      expect([name, tr.result.data]).toEqual([name, body]);
      expect((body as { meta: { apiVersion: string } }).meta.apiVersion).toBe("1");
    }
  });

  test("D30 encoding on a market", async () => {
    const m = (await json(call(app, `/v1/markets/${S.m0.toLowerCase()}`))).data as Record<
      string,
      unknown
    >;
    expect(m.address).toBe(S.m0);
    expect([m.kind, m.state, m.winner, m.settlePrice8]).toEqual([
      "ABOVE",
      "RESOLVED",
      1,
      "19000000000",
    ]);
    expect(typeof m.haltTs).toBe("number");
    expect(m.budget).toBe("2000000000");
    expect((m.rule as { void: string }).void).toContain("not at cost");
    expect(m.edgesShareEquivalent8).toEqual(["18800000000"]);
    const zone = settlement.tieZoneBounds(18_800_000_000n, 50).map(String);
    expect(m.tieBand).toEqual({ bps: 50, zones8: [zone], zonesShare8: [zone] });
    expect((m.rule as { settlement: string }).settlement).toContain(
      "the Chainlink price at the bell, usually within 0.5% of that print",
    );
    expect((m.rule as { text: string }).text).toBe(settlement.CLOSE_RULE_TEXT);
  });

  test("pagination: newest trades first, opaque cursor, null at the end", async () => {
    const p1 = await json(call(app, `/v1/markets/${S.m0}/trades?limit=2`));
    expect((p1.data as unknown[]).length).toBe(2);
    expect(typeof p1.nextCursor).toBe("string");
    const p2 = await json(call(app, `/v1/markets/${S.m0}/trades?limit=2&cursor=${p1.nextCursor}`));
    expect([(p2.data as unknown[]).length, p2.nextCursor]).toEqual([1, null]);
    const blocks = [...(p1.data as { block: number }[]), ...(p2.data as { block: number }[])].map(
      (x) => x.block,
    );
    expect(blocks).toEqual([16, 15, 14]);
  });

  test("filters, history intervals and the 1-minute aggregate", async () => {
    expect(((await json(call(app, "/v1/markets?kind=RANGE"))).data as unknown[]).length).toBe(1);
    expect(((await json(call(app, "/v1/markets?ticker=TSLA"))).data as unknown[]).length).toBe(0);
    const h = (await json(call(app, `/v1/markets/${S.m0}/history?interval=1m&from=0`))).data as {
      points: { close: string[] }[];
    };
    expect(h.points.length).toBeGreaterThan(0);
    expect(h.points.at(-1)?.close).toEqual(["520000000000000000", "480000000000000000"]);
  });

  test("positions, claims, builders, settlements, status and stats content", async () => {
    const pos = (await json(call(app, `/v1/positions/${S.bob}`))).data as {
      positions: unknown[];
      claimable: { market: string }[];
      deferred: unknown[];
    };
    expect([pos.positions.length, pos.claimable.map((c) => c.market), pos.deferred.length]).toEqual(
      [2, [S.m2], 1],
    );
    const cl = (
      await json(
        call(app, "/v1/claims/build", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ account: S.bob }),
        }),
      )
    ).data as { calls: { to: string; data: string }[] };
    expect(cl.calls.map((c) => c.to)).toEqual([S.m2]);
    const bld = (await json(call(app, `/v1/builders/${S.builder}`))).data as {
      accruals: { claimed: boolean }[];
      claimable: string[];
    };
    expect([bld.accruals[0]?.claimed, bld.claimable]).toEqual([true, []]);
    // The bundle the indexer's job built: Chainlink round evidence, checked at level 2 through the evidence reader.
    const st = (await json(call(app, "/v1/settlements/NVDA/20782"))).data as {
      ticker: string;
      close: { finalKind: string; round: { roundId: string; ageAtBellSec: number } };
      verification: { level: number; ok: boolean; rpc: string };
      markets: { recomputed: { matches: boolean }; tieZones8: [string, string][] }[];
      summary: Record<string, unknown>;
    };
    expect(st.summary).toMatchObject({
      level: 2,
      verifyOk: true,
      recomputeOk: true,
      rpc: "current",
    });
    expect("bytesUnavailable" in st.summary).toBe(false);
    expect([st.ticker, st.verification.level, st.verification.ok, st.verification.rpc]).toEqual([
      "NVDA",
      2,
      true,
      "current",
    ]);
    expect([st.close.finalKind, st.close.round.roundId, st.close.round.ageAtBellSec]).toEqual([
      "settled",
      S.closeRound.toString(),
      30,
    ]);
    expect(st.markets.length).toBe(3);
    expect(st.markets.every((m) => m.recomputed.matches && m.tieZones8.length > 0)).toBe(true);
    const status = (await json(call(app, "/v1/status"))).data as {
      indexer: { cursor: number; schemaVersion: number };
      settlement: Record<string, unknown>[];
      geofence: { mode: string };
    };
    expect([status.indexer.cursor, status.indexer.schemaVersion, status.geofence.mode]).toEqual([
      S.lastBlock,
      SCHEMA_VERSION,
      "header",
    ]);
    expect(status.settlement).toEqual([
      {
        token: S.token,
        tokenIsView: false,
        stockToken: S.token,
        ticker: "NVDA",
        date: "2026-11-25",
        final: true,
        dayVoid: "NONE",
        roundAgeAtBellSec: 30,
        proofLevel: 2,
        verifyOk: true,
        recomputeMatches: true,
        marketsFinal: true,
        flagsRead: false,
      },
    ]);
    // Between settleClose and settleMarkets the close is final and a market still trades.
    await t.sql`update markets set state = 0 where address = ${Buffer.from(S.m0.slice(2), "hex")}`;
    const [between] = (
      (await json(call(app, "/v1/status"))).data as { settlement: Record<string, unknown>[] }
    ).settlement;
    expect([between?.final, between?.marketsFinal]).toEqual([true, false]);
    await t.sql`update markets set state = 1 where address = ${Buffer.from(S.m0.slice(2), "hex")}`;
    const stats = (await json(call(app, "/v1/stats"))).data as {
      phase: string;
      value: { uniqueWallets: number };
    };
    expect([stats.phase, stats.value.uniqueWallets]).toEqual(["pre-launch", 2]);
  });

  test("errors: 404 and BAD_REQUEST naming the field; CORS for any origin; no cookies", async () => {
    const r = await call(app, `/v1/markets/0x${"ab".repeat(20)}`, {
      headers: { origin: "https://site.example" },
    });
    expect(r.status).toBe(404);
    const body404 = (await r.json()) as { error: { code: string; message: string } };
    expect(body404.error).toMatchObject({
      code: "NOT_FOUND",
      message: "Nothing was found for this request.",
    });
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("set-cookie")).toBeNull();
    const bad = await json(call(app, "/v1/markets/0x12"));
    expect(bad).toMatchObject({ error: { code: "BAD_REQUEST", details: { field: "address" } } });
    const badDate = await call(app, "/v1/markets?date=2026-13-45");
    expect([
      badDate.status,
      ((await badDate.json()) as { error: { code: string } }).error.code,
    ]).toEqual([400, "BAD_REQUEST"]);
    const shapeless = Buffer.from("{}").toString("base64url");
    const badCursor = await json(call(app, `/v1/markets?cursor=${shapeless}`));
    expect(badCursor).toMatchObject({
      error: { code: "BAD_REQUEST", details: { field: "cursor" } },
    });
    const trpcBad = (await trpcGet(app, "markets.get", { address: "0x12" }).then((x) =>
      x.json(),
    )) as { error: { data: { apiCode: string; httpStatus: number } } };
    expect(trpcBad.error.data).toMatchObject({ apiCode: "BAD_REQUEST", httpStatus: 400 });
  });

  test("many who ask for an intent at one block share one read of its nonce; a mined relay needs none", async () => {
    const reads: { functionName: string; blockNumber: bigint }[] = [];
    let fail = false;
    const client = {
      readContract: async (q: { functionName: string; blockNumber: bigint }) => {
        reads.push(q);
        if (fail) throw new Error("no answer");
        return false;
      },
    } as unknown as PublicClient;
    let head = 100n;
    // The stored intent's deadline is 1795700000: a block after it.
    const chain = stubChain({ head: async () => ({ number: head, timestamp: 1_795_700_001 }) });
    const live = createApp(testDeps(t.sql, { client, chain }));
    const executed = async () =>
      ((await json(call(live, `/v1/intents/${INTENT}`))).data as { executed: boolean | null })
        .executed;
    const all = await Promise.all(Array.from({ length: 200 }, executed));
    expect(new Set(all)).toEqual(new Set([false]));
    expect(reads.map((r) => [r.functionName, r.blockNumber])).toEqual([
      ["authorizationState", 100n],
    ]);
    // The next block is another question. Nobody's failed read is an answer.
    head = 101n;
    fail = true;
    expect(await executed()).toBeNull();
    fail = false;
    expect(await executed()).toBe(false);
    expect(reads).toHaveLength(3);
    const relay = (status: string) => t.sql`
      insert into relays (intent_id, account, market, mode, utc_day, status, tx)
      values (decode(${INTENT.slice(2)}, 'hex'), decode(${S.bob.slice(2)}, 'hex'), decode(${S.m0.slice(2)}, 'hex'),
              'eip3009', '2026-11-25', ${status}, decode(${"cd".repeat(32)}, 'hex'))
      on conflict (intent_id) do update set status = excluded.status`;
    head = 102n;
    try {
      // Both say that the signature was used, by our transaction or by another one.
      for (const status of ["mined", "superseded"]) {
        await relay(status);
        expect(await executed()).toBe(true);
      }
      expect(reads).toHaveLength(3);
      // A reverted or dropped one says nothing about it.
      for (const status of ["reverted", "dropped", "sent"]) {
        await relay(status);
        expect(await executed()).toBe(false);
      }
      expect(reads).toHaveLength(4);
    } finally {
      await t.sql`delete from relays`;
    }
  });

  test("an unused nonce is only said when nothing can use it any more, or while nobody has sent the order", async () => {
    const DEADLINE = 1_795_700_000;
    let used = false;
    const client = { readContract: async () => used } as unknown as PublicClient;
    /** `blockTs`: of the newest block that the API knows; the wall clock is `now`. */
    const executed = async (blockTs: number, now: number) => {
      const chain = stubChain({
        head: async () => ({ number: BigInt(blockTs), timestamp: blockTs }),
      });
      const deps = testDeps(t.sql, { client, chain, chainId: 8453, now: () => now });
      const r = await json(call(createApp(deps), `/v1/intents/${INTENT}`));
      return (r.data as { executed: boolean | null }).executed;
    };
    // Built and never sent: the owner can still send it.
    expect(await executed(DEADLINE - 60, DEADLINE - 58)).toBe(false);
    // The deadline has passed, but the block is from before it: a fill of the last seconds would not show in it.
    expect(await executed(DEADLINE - 1, DEADLINE + 5)).toBeNull();
    expect(await executed(DEADLINE, DEADLINE + 5)).toBeNull();
    expect(await executed(DEADLINE + 1, DEADLINE + 5)).toBe(false);
    try {
      for (const status of ["dropped", "sent", "reverted"]) {
        await t.sql`
          insert into relays (intent_id, account, market, mode, utc_day, status, tx)
          values (decode(${INTENT.slice(2)}, 'hex'), decode(${S.bob.slice(2)}, 'hex'), decode(${S.m0.slice(2)}, 'hex'),
                  'eip3009', '2026-11-25', ${status}, decode(${"cd".repeat(32)}, 'hex'))
          on conflict (intent_id) do update set status = excluded.status`;
        // It was sent once, so it may have been filled since that block.
        expect(await executed(DEADLINE - 60, DEADLINE - 58)).toBeNull();
        expect(await executed(DEADLINE + 2, DEADLINE + 5)).toBe(false);
      }
      // A nonce that is used stays used.
      used = true;
      expect(await executed(DEADLINE - 59, DEADLINE - 58)).toBe(true);
    } finally {
      await t.sql`delete from relays`;
    }
  });

  test("the API refuses an older schema (D49)", async () => {
    const empty = await freshDatabase({ migrate: false });
    await expect(checkSchema(empty.sql)).rejects.toThrow(`older than ${SCHEMA_VERSION}`);
    await empty.drop();
  });
});
