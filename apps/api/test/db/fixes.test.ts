import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { alertStore, tsParam } from "@closari/db";
import { ensureRoles, freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { bundleFindings, feedFindings } from "@closari/indexer";
import { SCENARIO as S, seedFull } from "@closari/indexer/testing";
import { alertRow } from "@closari/service";
import { z } from "zod";
import { createApp } from "../../src/app.ts";
import { proc, runProc } from "../../src/procs/registry.ts";
import { RELAY_COUNTED } from "../../src/trade/relay.ts";
import { call, NOW, stubChain, testDeps, trpcGet } from "../support.ts";

const hexOf = (a: string) => `decode('${a.slice(2)}','hex')`;
const json = async (r: Response | Promise<Response>) =>
  (await r).json() as Promise<Record<string, any>>;

describe.skipIf(noPg())("API fixes over the scenario day", () => {
  let t: TestDb;
  beforeAll(async () => {
    await ensureRoles();
    t = await freshDatabase();
    await seedFull(t);
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("two blocks in the same second: the last price and the series follow block order", async () => {
    const ts = new Date((S.close + 60) * 1_000).toISOString();
    const row = (block: number, tx: string, prices: string[]) =>
      t.sql.unsafe(`
        insert into trades (ts, block, block_hash, tx, log_index, market, owner, outcome, is_buy, shares, gross, fee, builder, prices_wad)
        values ('${ts}', ${block}, '\\x${"0".repeat(63)}${block % 10}', '\\x${tx.repeat(32)}', 0, ${hexOf(S.m3)}, ${hexOf(S.alice)}, 0, true, 1, 1, 0, null, '${JSON.stringify(prices)}'::jsonb);
        insert into price_points (ts, market, outcome, price_wad, trade_tx, log_index, block)
        values ('${ts}', ${hexOf(S.m3)}, 0, ${prices[0]}, '\\x${tx.repeat(32)}', 0, ${block}),
               ('${ts}', ${hexOf(S.m3)}, 1, ${prices[1]}, '\\x${tx.repeat(32)}', 0, ${block})`);
    // Inserted newest block first, so physical or timestamp order would give the wrong answer.
    await row(61, "bb", ["610000000000000000", "390000000000000000"]);
    await row(60, "aa", ["400000000000000000", "600000000000000000"]);
    const app = createApp(testDeps(t.sql));
    const m = (await json(call(app, `/v1/markets/${S.m3}`))).data;
    expect(m.lastPricesWad).toEqual(["610000000000000000", "390000000000000000"]);
    const h = (await json(call(app, `/v1/markets/${S.m3}/history?interval=trade&from=0`))).data;
    expect(h.points.map((p: { block: number }) => p.block)).toEqual([60, 61]);
    const pos = (await json(call(app, `/v1/positions/${S.alice}`))).data;
    expect(pos.positions.length).toBeGreaterThan(0);
  });

  test("history buckets of 5m, 15m, 1h and 1d", async () => {
    const app = createApp(testDeps(t.sql));
    const step = { "5m": 300, "15m": 900, "1h": 3_600, "1d": 86_400 };
    for (const [interval, s] of Object.entries(step)) {
      const h = (await json(call(app, `/v1/markets/${S.m0}/history?interval=${interval}&from=0`)))
        .data;
      expect([interval, h.points.length > 0]).toEqual([interval, true]);
      for (const p of h.points) expect(p.ts % s).toBe(0);
      expect(h.points.at(-1).close).toEqual(["520000000000000000", "480000000000000000"]);
    }
  });

  test("claimables skip paid claims and read concurrently, bounded", async () => {
    let inFlight = 0;
    let peak = 0;
    const asked: string[] = [];
    const chain = stubChain({
      claimable: async (m, a) => {
        asked.push(`${m}|${a}`);
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight--;
        return m === S.m2 && a === S.bob ? 2_000_000n : 0n;
      },
    });
    const app = createApp(testDeps(t.sql, { chain }));
    const bob = (await json(call(app, `/v1/positions/${S.bob}`))).data;
    expect(bob.claimable.map((c: { market: string }) => c.market)).toEqual([S.m2]);
    expect(peak).toBe(2); // m0 (resolved, unclaimed) and m2 (deferred) at once
    asked.length = 0;
    await json(call(app, `/v1/positions/${S.alice}`));
    expect(asked).toEqual([]); // alice's only final market (m0) is paid: no chain read
  });

  test("an unexpected failure is logged with the procedure name and never reaches the client", async () => {
    const lines: unknown[][] = [];
    const deps = testDeps(t.sql, { log: (...a: unknown[]) => void lines.push(a) } as never);
    const boom = proc({
      name: "test.boom",
      kind: "query",
      method: "GET",
      path: "/boom",
      cls: "read",
      description: "A failing procedure",
      input: z.object({}),
      async run() {
        throw new TypeError("postgres://user:secret@host");
      },
    });
    await expect(runProc(boom, { deps, client: {} as never }, {})).rejects.toMatchObject({
      code: "INTERNAL",
    });
    const app = createApp(deps, [boom]);
    // With X-Real-IP, as the proxy sends it: no one-time proxy warning joins the log lines counted here.
    const r = await call(app, "/v1/boom", { headers: { "x-real-ip": "203.0.113.7" } });
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toContain("secret");
    expect(lines.length).toBe(2);
    for (const l of lines) {
      expect(l[0]).toBe("error");
      expect(l[2]).toMatchObject({ proc: "test.boom", code: "INTERNAL" });
      expect(JSON.stringify(l)).not.toContain("secret");
      expect(String((l[2] as { error: string }).error)).toContain("TypeError");
    }
  });

  test("out-of-range input is a 400, not a 500", async () => {
    const app = createApp(testDeps(t.sql));
    const cursor = Buffer.from('{"b":1e300,"l":0}').toString("base64url");
    for (const path of [
      `/v1/markets/${S.m0}/trades?cursor=${cursor}`,
      "/v1/markets?date=99999999999",
      "/v1/settlements/NVDA/99999999999",
      `/v1/markets/${S.m0}/history?from=99999999999999`,
    ]) {
      const r = await call(app, path);
      expect([path, r.status]).toEqual([path, 400]);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("BAD_REQUEST");
    }
  });

  test("tRPC BAD_REQUEST names the field like REST; empty-input procedures take no argument", async () => {
    const app = createApp(testDeps(t.sql));
    const bad = await json(trpcGet(app, "markets.get", { address: "0x12" }));
    expect(bad.error.data.details).toMatchObject({ field: "address" });
    for (const name of ["pool.get", "status.get", "stats.get"]) {
      const r = await call(app, `/trpc/${name}`);
      expect([name, r.status]).toEqual([name, 200]);
    }
  });

  test("CORS: Retry-After is exposed and credentials are never allowed", async () => {
    const app = createApp(testDeps(t.sql));
    const r = await call(app, "/v1/pool", { headers: { origin: "https://site.example" } });
    expect(r.headers.get("access-control-expose-headers")).toContain("Retry-After");
    expect(r.headers.get("access-control-allow-credentials")).toBeNull();
    const pre = await call(app, "/v1/pool", {
      method: "OPTIONS",
      headers: { origin: "https://site.example", "access-control-request-method": "GET" },
    });
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("status shows the indexer's alerts and the API's own, which are kept apart", async () => {
    const [ix, api] = [alertStore(t.sql), alertStore(t.sql, "api_alerts")];
    const shown = async () => {
      const { open, resolved7d } = (await json(call(createApp(testDeps(t.sql)), "/v1/status"))).data
        .alerts as Record<string, { key: string; source: string; count: number }[]>;
      const mine = (x: typeof open) =>
        x
          ?.filter((a) => a.key === "l4")
          .map((a) => [a.source, a.count])
          .sort();
      return [mine(open), mine(resolved7d)];
    };
    const row = { code: "relayFeeCap", key: "l4", msg: "m" } as const;
    await ix.upsert(alertRow("indexer", row));
    for (let i = 0; i < 2; i++) await api.upsert(alertRow("api", row));
    try {
      expect(await shown()).toEqual([
        [
          ["api", 2],
          ["indexer", 1],
        ],
        [],
      ]);
      await api.resolve("l4");
      expect(await shown()).toEqual([[["indexer", 1]], [["api", 2]]]);
    } finally {
      await t.sql`delete from alerts where key = 'l4'`;
      await t.sql`delete from api_alerts where key = 'l4'`;
    }
  });

  test("the closari_api role (not a superuser) reads everything the endpoints read", async () => {
    const [role] = await t.sql<
      { rolsuper: boolean }[]
    >`select rolsuper from pg_roles where rolname = 'closari_api'`;
    expect(role?.rolsuper).toBe(false);
    const [mat] = await t.sql<{ s: string; n: string }[]>`
      select materialization_hypertable_schema as s, materialization_hypertable_name as n
      from timescaledb_information.continuous_aggregates where view_name = 'price_1m'`;
    const tables = [
      "markets",
      "assets",
      "trades",
      "price_points",
      "price_1m",
      "positions",
      "pnl",
      "claims",
      "settlements",
      "proof_bundles",
      "alerts",
      "calendar_days",
      "listings",
      "withdraw_requests",
      "relays",
      "builder_accruals",
      "fee_distributions",
      "pool_snapshots",
      "indexer_cursor",
      "block_hashes",
      "service_state",
      "api_alerts",
      "api_state",
    ].map((x) => `public.${x}`);
    if (mat) tables.push(`${mat.s}.${mat.n}`);
    await t.sql.begin(async (tx) => {
      await tx.unsafe("set local role closari_api");
      for (const tb of tables) await tx.unsafe(`select count(*) from ${tb}`);
      await tx.unsafe(
        "select time_bucket('5 minutes'::interval, bucket), first(open, bucket), last(close, bucket) from price_1m group by 1",
      );
    });
  });

  test("status: an old open alert is listed however many newer alerts were resolved (M1)", async () => {
    await t.sql`insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count)
      values ('m1.open', 'monitorX', 'critical', 'indexer', 'm', '{}', now() - interval '6 days',
              now() - interval '6 days', 1)`;
    await t.sql.unsafe(`
      insert into alerts (key, code, severity, source, msg, detail, first_seen, last_seen, count, resolved_at)
      select 'm1.resolved.' || i, 'monitorY', 'warn', 'indexer', 'm', '{}', now() - interval '1 hour',
             now() - interval '1 hour', 1, now() - interval '30 minutes'
      from generate_series(1, 200) i`);
    try {
      const app = createApp(testDeps(t.sql));
      const st = (await json(call(app, "/v1/status"))).data;
      const open = st.alerts.open.find((a: { key: string }) => a.key === "m1.open");
      expect(open).toMatchObject({ severity: "critical", resolvedAt: null });
      expect(st.alerts.resolved7d.length).toBe(200);
    } finally {
      await t.sql`delete from alerts where key like 'm1.%'`;
    }
  });

  test("status: settlement rows carry verifyOk from the stored bundle (M2)", async () => {
    const app = createApp(testDeps(t.sql));
    type Row = { proofLevel: number | null; verifyOk: boolean | null };
    const rows = async () => (await json(call(app, "/v1/status"))).data.settlement as Row[];
    const all = await rows();
    for (const r of all) expect("verifyOk" in r).toBe(true);
    const withBundle = all.filter((r) => r.proofLevel !== null);
    expect(withBundle.length).toBeGreaterThan(0);
    for (const r of withBundle) expect(r.verifyOk).toBe(true);
    await t.sql`update proof_bundles set verify_ok = false`;
    try {
      for (const r of (await rows()).filter((x) => x.proofLevel !== null))
        expect(r.verifyOk).toBe(false);
    } finally {
      await t.sql`update proof_bundles set verify_ok = true`;
    }
  });

  test("status: a day whose close has passed and that nobody settled is listed as not final (M8s)", async () => {
    const [tip] = await t.sql`
      select extract(epoch from ts)::int as ts from block_hashes order by number desc limit 1`;
    const indexed = Number(tip?.ts);
    // The scenario's listing once more on another day or for another token, which nobody settles.
    let n = 1_000;
    const list = (dayId: number, closeTs: number | null, token = S.token) => t.sql`
      insert into listings (block, block_hash, tx, log_index, ts, token, day_id, ref_price8, multiplier, tie_band_bps,
        ref_round_id, cl_feed, created_ts, open_ts, close_ts, reads_unavailable, markets, skipped)
      select block, block_hash, tx, ${n++}, ts, ${Buffer.from(token.slice(2), "hex")}, ${dayId}, ref_price8, multiplier,
        tie_band_bps, ref_round_id, cl_feed, created_ts, open_ts,
        ${closeTs === null ? null : tsParam(t.sql, closeTs)}, ${closeTs === null}, '[]'::jsonb, skipped
      from listings where token = ${Buffer.from(S.token.slice(2), "hex")} and day_id = ${S.day}`;
    await list(S.day, indexed - 60, S.token2); // the same day, settled for the other token only
    await list(S.day - 1, indexed); // the bell is the indexed block's own second
    await list(S.day - 2, null); // dayInfo could not be read: the calendar has the close
    await t.sql`insert into calendar_days (day_id, close_ts, onchain, listed)
      values (${S.day - 2}, ${tsParam(t.sql, indexed - 172_800)}, true, true)`;
    for (const d of [5, 6, 7]) await list(S.day - d, indexed - d * 86_400);
    await list(S.day + 1, null); // no close known at all
    await list(S.day + 2, indexed + 1); // still open at the indexed block, whatever the server's clock says
    try {
      const app = createApp(testDeps(t.sql, { now: () => indexed + 30 * 86_400 }));
      const rows = (await json(call(app, "/v1/status"))).data.settlement as Record<
        string,
        unknown
      >[];
      expect(rows.map((r) => [r.date, r.token, r.final])).toEqual([
        ["2026-11-25", S.token, true],
        ["2026-11-25", S.token2, false],
        ["2026-11-24", S.token, false],
        ["2026-11-23", S.token, false],
        ["2026-11-20", S.token, false],
        ["2026-11-19", S.token, false],
      ]);
      expect(rows[2]).toEqual({
        token: S.token,
        tokenIsView: false,
        stockToken: S.token,
        ticker: "NVDA",
        date: "2026-11-24",
        final: false,
        dayVoid: "NONE",
        roundAgeAtBellSec: null,
        proofLevel: null,
        verifyOk: null,
        recomputeMatches: null,
        marketsFinal: false,
        flagsRead: false,
      });
    } finally {
      await t.sql`delete from listings where log_index >= 1000`;
      await t.sql`delete from calendar_days where day_id = ${S.day - 2}`;
    }
  });

  test("status: a traded market without a result holds up every listing, and says until when", async () => {
    const [market, untraded] = [S.m0, S.m3].map((a) => Buffer.from(a.slice(2), "hex")) as [
      Buffer,
      Buffer,
    ];
    const waits = async () =>
      (
        (await json(call(createApp(testDeps(t.sql)), "/v1/status"))).data as {
          listingWaits?: { note: string; for: Record<string, unknown>[] };
        }
      ).listingWaits;
    const [cur] =
      await t.sql`select c.block, extract(epoch from b.ts)::float8 as ts from indexer_cursor c
      join block_hashes b on b.number = c.block where c.stream = 'main'`;
    const at = async (ts: number) =>
      void (await t.sql`update block_hashes set ts = to_timestamp(${ts}) where number = ${cur?.block as number}`);
    try {
      expect(await waits()).toBeUndefined();
      await t.sql`update markets set state = 0 where address = ${market}`;
      await at(S.close + 419);
      expect(await waits()).toBeUndefined();
      await at(S.close + 420);
      expect(await waits()).toMatchObject({
        note: expect.stringContaining("no stock's next day can be listed"),
        for: [{ token: S.token, ticker: "NVDA", date: "2026-11-25", voidFrom: S.close + 7_201 }],
      });
      // One that nobody traded holds up nobody else. (An earlier test of this file gave it a trade.)
      await t.sql`delete from trades where market = ${untraded}`;
      await t.sql`update markets set state = 1 where address = ${market}`;
      await t.sql`update markets set state = 0 where address = ${untraded}`;
      expect(await waits()).toBeUndefined();
    } finally {
      await t.sql`update markets set state = 1 where address in (${market}, ${untraded})`;
      await at(cur?.ts as number);
    }
  });

  test("status: settlement and feed alerts keep their own codes; a shortfall shows the level reached (M8s)", async () => {
    // The indexer's own findings: a level shortfall (checks passed, one could not run at full depth), a failed check
    // with a recompute mismatch, and every feed alert.
    const now = NOW;
    const findings = [
      ...bundleFindings(
        [
          {
            token: S.token,
            dayId: S.day,
            level: 1,
            ok: true,
            recomputeOk: true,
            expired: false,
            sameBlock: null,
          },
          {
            token: S.token,
            dayId: S.day - 1,
            level: 0,
            ok: false,
            recomputeOk: false,
            expired: false,
            sameBlock: null,
          },
        ],
        2,
      ),
      // Final at level 2 because the settlement block itself changed the state (an archive RPC expects 3).
      ...bundleFindings(
        [
          { dayId: S.day - 2, sameBlock: "latest" as const },
          { dayId: S.day - 3, sameBlock: "token" as const },
        ].map((x) => ({
          ...x,
          token: S.token,
          level: 2,
          ok: true,
          recomputeOk: true,
          expired: false,
        })),
        3,
      ),
      ...feedFindings(
        [
          {
            token: S.token,
            ticker: "NVDA",
            feed: S.clFeed,
            tieBandBps: 50,
            unreadable: true,
            updatedAt: now - 80_000,
            phase: 2,
            accessController: S.token,
            medianStepBps: 100,
            lastPhase: { phase: 2, changedAt: now - 60 },
            settledPhaseChangeAt: null,
          },
        ],
        now,
        true,
      ),
    ];
    const store = alertStore(t.sql);
    // The two the bundle job raises itself.
    const own = (["proofLevelStuck", "proofBuildFailing"] as const).map((code) => ({
      key: `${code}:${S.token}:${S.day}`,
      code,
    }));
    const keys = [...findings, ...own].map((x) => x.key);
    for (const x of findings) await store.upsert(alertRow("monitor", x));
    for (const x of own) await store.upsert(alertRow("indexer", { ...x, msg: "stuck" }));
    await t.sql`update proof_bundles set level = 1`;
    try {
      const app = createApp(testDeps(t.sql));
      const st = (await json(call(app, "/v1/status"))).data;
      const codes = (st.alerts.open as { code: string; severity: string }[])
        .filter((a) => /^(proof|recompute|feed)/.test(a.code))
        .map((a) => `${a.code}:${a.severity}`)
        .sort();
      expect(codes).toEqual([
        "feedAccessController:critical",
        "feedPhaseChange:critical",
        "feedStale:warn",
        "feedStepAboveBand:warn",
        "feedUnreadable:critical",
        "proofBuildFailing:warn",
        "proofLevelSameBlock:info",
        "proofLevelSameBlockToken:warn",
        "proofLevelShortfall:warn",
        "proofLevelStuck:warn",
        "proofUnverifiable:warn",
        "recomputeMismatch:critical",
      ]);
      // The row reports the level the bundle reached, never the one the indexer aimed for.
      const row = (st.settlement as Record<string, unknown>[]).find((r) => r.ticker === "NVDA");
      expect(row).toMatchObject({ proofLevel: 1, verifyOk: true, roundAgeAtBellSec: 30 });
      const rec = (await json(call(app, `/v1/settlements/NVDA/${S.day}`))).data;
      expect(rec.summary.level).toBe(1);
    } finally {
      await t.sql`delete from alerts where key in ${t.sql(keys)}`;
      await t.sql`update proof_bundles set level = 2`;
    }
  });

  test("relays today count sent, mined, reverted and superseded alike in accounts, status and the caps (M4)", async () => {
    const day = new Date(NOW * 1_000).toISOString().slice(0, 10);
    const statuses = ["sent", "mined", "reverted", "superseded", "dropped"];
    for (const [i, st] of statuses.entries())
      await t.sql.unsafe(
        `insert into relays (intent_id, account, market, mode, utc_day, status, fee_wei)
         values ('\\x0${i + 1}', ${hexOf(S.alice)}, ${hexOf(S.m0)}, 'eip3009', '${day}', '${st}', 1)`,
      );
    try {
      const app = createApp(testDeps(t.sql));
      const acct = (await json(call(app, `/v1/accounts/${S.alice}`))).data;
      expect(acct.relaysToday).toBe(4);
      const st = (await json(call(app, "/v1/status"))).data;
      expect(st.relay.today).toEqual({ trades: 4, feeWei: "4" });
      expect([...RELAY_COUNTED].sort()).toEqual(["mined", "reverted", "sent", "superseded"]);
    } finally {
      await t.sql`delete from relays`;
    }
  });
});
