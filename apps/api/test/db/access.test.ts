import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { jsonb } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { SCENARIO as S, seedFull } from "@closari/indexer/testing";
import { createApp, MAX_BATCH } from "../../src/app.ts";
import { installAccess } from "../../src/deps.ts";
import { ApiError } from "../../src/errors.ts";
import { hashKey, newKey } from "../../src/keys.ts";
import { LIMITS, RateLimiter } from "../../src/limits.ts";
import { call, testDeps } from "../support.ts";

const FAKE_RELAY = {
  enabled: async () => true,
  relay: async () => ({ relayId: 1, txHash: `0x${"00".repeat(32)}` }),
};

describe.skipIf(noPg())("geofence scope, rate limits and keys over HTTP", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase();
    await seedFull(t);
  });
  afterAll(async () => {
    await t?.drop();
  });
  const setup = (
    env: Record<string, string> = {},
    relay: unknown = FAKE_RELAY,
    log: (...a: unknown[]) => void = () => {},
  ) => {
    const deps = testDeps(t.sql, { log } as never, env);
    deps.services.relay = relay;
    // Time stands still for the buckets, so the counts below do not depend on how fast the requests run.
    const keys = installAccess(deps, new RateLimiter(() => 0));
    return { app: createApp(deps), keys };
  };
  const app = (...a: Parameters<typeof setup>) => setup(...a).app;
  const until = async (f: () => Promise<boolean>, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!(await f())) {
      if (Date.now() > end) throw new Error("condition not met in time");
      await Bun.sleep(10);
    }
  };
  const post = (
    a: ReturnType<typeof app>,
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
    peer = "127.0.0.1",
  ) =>
    call(
      a,
      path,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      peer,
    );
  const US = { "x-closari-country": "US" };
  const BUY = { market: S.m0, owner: S.alice, outcome: 1, side: "buy", shares: "1000000" };
  const DEPOSIT = { kind: "deposit", from: S.alice, assets: "100000000" };
  const RELAY = { intentId: `0x${"11".repeat(32)}`, signature: "0x12" };

  test("blocked: buy build, relay and pool deposit, with the 451 body", async () => {
    const a = app();
    const r1 = await post(a, "/v1/trades/build", BUY, US);
    expect(r1.status).toBe(451);
    expect(await r1.json()).toEqual({
      error: {
        code: "GEO_BLOCKED",
        message:
          "New positions and pool deposits cannot be made from this jurisdiction through this API. Exits stay open.",
        details: { scope: "buy", reason: "country" },
      },
    });
    expect((await post(a, "/v1/trades/relay", RELAY, US)).status).toBe(451);
    expect((await post(a, "/v1/pool/build", DEPOSIT, US)).status).toBe(451);
    // tRPC: the nearest code, with the API code and 451 in error.data.
    const tr = await post(a, "/trpc/trades.build", BUY, US);
    const body = (await tr.json()) as { error: { data: { apiCode: string; httpStatus: number } } };
    expect([body.error.data.apiCode, body.error.data.httpStatus]).toEqual(["GEO_BLOCKED", 451]);
  });

  // Production runs strict: a visitor whose country nobody could tell keeps every exit.
  test("strict: an unknown country is refused buys, relays and pool deposits, with the reason, and nothing else", async () => {
    const a = app({ GEOFENCE_MODE: "strict" });
    for (const [i, country] of [null, "XX", ""].entries()) {
      const headers: Record<string, string> = {
        "x-real-ip": `198.51.100.${i + 1}`,
        ...(country === null ? {} : { "x-closari-country": country }),
      };
      for (const [path, body, scope] of [
        ["/v1/trades/build", BUY, "buy"],
        ["/v1/trades/build", { ...BUY, mode: "direct" }, "buy"],
        ["/v1/trades/relay", RELAY, "relay"],
        ["/v1/pool/build", DEPOSIT, "deposit"],
      ] as const) {
        const r = await post(a, path, body, headers);
        expect([r.status, await r.json()]).toEqual([
          451,
          {
            error: {
              code: "GEO_BLOCKED",
              message:
                "Your country could not be determined, so new positions and pool deposits cannot be made through this API. Exits stay open.",
              details: { scope, reason: "noCountry" },
            },
          },
        ]);
      }
      // A sell reaches the chain, which this test has none of; it is not the geofence that stops it.
      const sell = await post(a, "/v1/trades/build", { ...BUY, side: "sell" }, headers);
      expect(((await sell.json()) as { error: { code: string } }).error.code).toBe("UPSTREAM_RPC");
      const open: [string, unknown][] = [
        ["/v1/claims/build", { account: S.bob }],
        ["/v1/pool/build", { kind: "withdrawInstant", owner: S.lp, shares: "1000000" }],
        ["/v1/pool/build", { kind: "requestWithdraw", owner: S.lp, shares: "10000000" }],
        ["/v1/pool/build", { kind: "claimWithdrawal", receiver: S.lp }],
      ];
      for (const [path, body] of open)
        expect((await post(a, path, body, headers)).status).toBe(200);
      for (const path of [
        `/v1/markets/${S.m0}`,
        `/v1/positions/${S.bob}`,
        "/v1/pool",
        "/v1/status",
      ])
        expect((await call(a, path, { headers })).status).toBe(200);
      const g = (await (await call(a, "/v1/geo", { headers })).json()) as { data: object };
      expect(g.data).toMatchObject({ blocked: true, reason: "noCountry", mode: "strict" });
    }
    // A known country that is not on the list may buy: the refusal is then no 451.
    const jp = await post(a, "/v1/trades/build", BUY, { "x-closari-country": "JP" });
    expect(jp.status).not.toBe(451);
  });

  test("open: reads, sells, claims, withdrawals, intents and the geo endpoint", async () => {
    const a = app({ GEOFENCE_REGION_HEADER: "X-Closari-Region" });
    expect((await call(a, `/v1/markets/${S.m0}`, { headers: US })).status).toBe(200);
    expect((await post(a, "/v1/trades/build", { ...BUY, side: "sell" }, US)).status).not.toBe(451);
    expect((await post(a, "/v1/claims/build", { account: S.bob }, US)).status).toBe(200);
    expect(
      (
        await post(
          a,
          "/v1/pool/build",
          { kind: "withdrawInstant", owner: S.lp, shares: "1000000" },
          US,
        )
      ).status,
    ).toBe(200);
    expect((await call(a, `/v1/intents/0x${"22".repeat(32)}`, { headers: US })).status).toBe(404);
    const g = (await (
      await call(a, "/v1/geo", { headers: { ...US, "x-closari-region": "US-NY" } })
    ).json()) as { data: Record<string, unknown> };
    expect(g.data).toMatchObject({
      country: "US",
      region: "US-NY",
      blocked: true,
      reason: "country",
      mode: "header",
    });
    expect(String(g.data.note)).toContain("mitigation, not a defence");
    expect(g.data.scope).toEqual([
      "trades.build for buys",
      "trades.relay",
      "pool.build for deposits",
    ]);
  });

  test("a header from an untrusted peer is ignored; strict mode blocks a missing header", async () => {
    const a = app();
    const r = await post(a, "/v1/trades/build", BUY, US, "198.51.100.7");
    expect(r.status).not.toBe(451);
    const g = (await (
      await call(a, "/v1/geo", { headers: { ...US, "x-real-ip": "203.0.113.5" } }, "198.51.100.7")
    ).json()) as { data: Record<string, unknown> };
    expect([g.data.country, g.data.blocked]).toEqual([null, false]);
    const strict = app({ GEOFENCE_MODE: "strict" });
    expect((await post(strict, "/v1/trades/relay", RELAY)).status).toBe(451);
    expect((await call(strict, "/v1/pool")).status).toBe(200);
  });

  test("IP bucket: 600 reads a minute, then 429 with Retry-After; a key has its own larger bucket", async () => {
    const a = app();
    for (let i = 0; i < LIMITS.read[0]; i++)
      expect((await call(a, "/v1/pool", {}, "10.9.9.9")).status).toBe(200);
    const r = await call(a, "/v1/pool", {}, "10.9.9.9");
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("RATE_LIMITED");
    const key = (
      (await (await post(a, "/v1/keys", {}, {}, "10.9.9.8")).json()) as {
        data: { key: string };
      }
    ).data.key;
    expect(key).toMatch(/^cls_[A-Za-z0-9_-]{43}$/);
    const withKey = { headers: { authorization: `Bearer ${key}` } };
    // A key not seen before is looked up only after the caller's IP bucket pays for it: from the spent IP, refused.
    expect((await call(a, "/v1/pool", withKey, "10.9.9.9")).status).toBe(429);
    // Once known (here, from another address) the key spends only its own bucket.
    expect((await call(a, "/v1/pool", withKey, "10.9.9.7")).status).toBe(200);
    expect((await call(a, "/v1/pool", withKey, "10.9.9.9")).status).toBe(200);
    const [row] =
      await t.sql`select key_prefix, last_used_day from api_keys where key_prefix = ${key.slice(0, 8)}`;
    expect(row?.last_used_day).not.toBeNull();
    // Only the hash is stored: neither the key text nor its bytes appear in any column of any row that could hold
    // it (bytea is rendered as hex in JSON, so both forms are looked for).
    const forms = [
      key,
      key.slice(4),
      Buffer.from(key).toString("hex"),
      Buffer.from(key.slice(4)).toString("hex"),
    ];
    const rows = await t.sql<{ j: string }[]>`
      select row_to_json(k)::text as j from api_keys k
      union all select row_to_json(l)::text from api_key_links l
      union all select row_to_json(a)::text from alerts a
      union all select row_to_json(a)::text from api_alerts a`;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows)
      for (const f of forms) expect(r.j.toLowerCase()).not.toContain(f.toLowerCase());
    const [hashed] = await t.sql<{ n: number }[]>`
      select count(*)::int as n from api_keys where key_hash = ${Buffer.from(hashKey(key).slice(2), "hex")}`;
    expect(hashed?.n).toBe(1);
  });

  test("clients behind the trusted proxy get their own buckets from X-Real-IP", async () => {
    const a = app();
    for (let i = 0; i < LIMITS.build[0]; i++)
      expect(
        (await post(a, "/v1/claims/build", { account: S.bob }, { "x-real-ip": "203.0.113.1" }))
          .status,
      ).toBe(200);
    expect(
      (await post(a, "/v1/claims/build", { account: S.bob }, { "x-real-ip": "203.0.113.1" }))
        .status,
    ).toBe(429);
    expect(
      (await post(a, "/v1/claims/build", { account: S.bob }, { "x-real-ip": "203.0.113.2" }))
        .status,
    ).toBe(200);
  });

  test("a tRPC batch of N procedures costs N tokens and its 429 carries Retry-After", async () => {
    const a = app();
    const peer = "10.6.6.6";
    const batch = (n: number) =>
      call(
        a,
        `/trpc/${Array(n).fill("pool.get").join(",")}?batch=1&input=${encodeURIComponent(
          JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), {}]))),
        )}`,
        {},
        peer,
      );
    const limited = async (r: Response) =>
      ((await r.json()) as { error?: { data: { apiCode: string } } }[]).filter(
        (x) => x.error?.data.apiCode === "RATE_LIMITED",
      ).length;
    // 24 × 25 + 1 = 601 reads against a bucket of 600: exactly one is refused.
    for (let i = 0; i < 23; i++) expect(await limited(await batch(25))).toBe(0);
    expect(await limited(await batch(5))).toBe(0);
    const r = await batch(21);
    expect(r.status).toBe(207);
    expect(await limited(r.clone())).toBe(1);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    // The bucket is spent: a single read is refused too.
    expect((await call(a, "/v1/pool", {}, peer)).status).toBe(429);
    // Mutations: 63 builds in POST batches, the build bucket holds 60.
    const m = 21;
    const builds = () =>
      call(
        a,
        `/trpc/${Array(m).fill("claims.build").join(",")}?batch=1`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            Object.fromEntries(
              Array.from({ length: m }, (_, i) => [String(i), { account: S.bob }]),
            ),
          ),
        },
        "10.6.6.7",
      );
    for (let i = 0; i < 2; i++) expect((await builds()).status).toBe(200);
    // 42 of the 60 are used, so 3 of these 21 are too many.
    const r2 = await builds();
    const items2 = (await r2.json()) as { error?: { data: { apiCode: string } } }[];
    expect(items2.filter((x) => x.error?.data.apiCode === "RATE_LIMITED").length).toBe(3);
    expect(r2.headers.get("retry-after")).not.toBeNull();
    // A single tRPC call that is limited is a 429 with Retry-After.
    const r3 = await call(a, "/trpc/pool.get", {}, peer);
    expect(r3.status).toBe(429);
    expect(Number(r3.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
  });

  test("a batch with an unknown key: at most one database lookup, and batches above 25 are refused", async () => {
    const { app: a, keys } = setup();
    const auth = { authorization: `Bearer ${newKey()}` };
    const batch = (n: number, peer: string) =>
      call(
        a,
        `/trpc/${Array(n).fill("pool.get").join(",")}?batch=1&input=${encodeURIComponent(
          JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i), {}]))),
        )}`,
        { headers: auth },
        peer,
      );
    const before = keys.lookups;
    const big = await batch(100, "10.4.4.1");
    expect(big.status).toBe(400);
    expect(keys.lookups).toBe(before);
    const r = await batch(MAX_BATCH, "10.4.4.2");
    const items = (await r.json()) as { error?: { data: { apiCode: string } } }[];
    expect(items.length).toBe(MAX_BATCH);
    expect(items.every((x) => x.error?.data.apiCode === "API_KEY_INVALID")).toBe(true);
    expect(keys.lookups - before).toBeLessThanOrEqual(1);
    // The unknown key is remembered: the next request does not reach the database either.
    await batch(MAX_BATCH, "10.4.4.3");
    expect(keys.lookups - before).toBeLessThanOrEqual(1);
  });

  test("invalid input is charged before it is parsed (REST and tRPC)", async () => {
    const a = app();
    for (let i = 0; i < 20; i++)
      expect((await post(a, "/v1/claims/build", { account: "nope" }, {}, "10.8.8.1")).status).toBe(
        400,
      );
    for (let i = 0; i < 20; i++) {
      const r = await call(
        a,
        "/v1/claims/build",
        { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" },
        "10.8.8.1",
      );
      expect(r.status).toBe(400);
    }
    for (let i = 0; i < 20; i++)
      expect(
        (await post(a, "/trpc/claims.build", { account: "nope" }, {}, "10.8.8.1")).status,
      ).toBe(400);
    expect((await post(a, "/v1/claims/build", { account: S.bob }, {}, "10.8.8.1")).status).toBe(
      429,
    );
  });

  test("a daily relay cap (429) carries Retry-After until the next UTC midnight", async () => {
    const capped = {
      enabled: async () => true,
      relay: async () => {
        throw new ApiError("RELAY_ACCOUNT_CAP", { perDay: 20 });
      },
    };
    const a = app({}, capped);
    const r = await post(a, "/v1/trades/relay", RELAY);
    expect(r.status).toBe(429);
    const wait = Number(r.headers.get("retry-after"));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(86_400);
  });

  test("keys: at most 5 per IP per UTC day; unknown keys are 401 and still spend the IP bucket", async () => {
    const a = app();
    for (let i = 0; i < 5; i++)
      expect((await post(a, "/v1/keys", {}, {}, "10.7.7.7")).status).toBe(200);
    const sixth = await post(a, "/v1/keys", {}, {}, "10.7.7.7");
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const bad = { headers: { authorization: `Bearer cls_${"x".repeat(43)}` } };
    const r = await call(a, "/v1/pool", bad, "10.5.5.5");
    expect([r.status, ((await r.json()) as { error: { code: string } }).error.code]).toEqual([
      401,
      "API_KEY_INVALID",
    ]);
    for (let i = 0; i < LIMITS.read[0] - 1; i++)
      expect((await call(a, "/v1/pool", bad, "10.5.5.5")).status).toBe(401);
    expect((await call(a, "/v1/pool", bad, "10.5.5.5")).status).toBe(429);
    const malformed = await call(
      a,
      "/v1/pool",
      { headers: { authorization: "Bearer nope" } },
      "10.5.5.4",
    );
    expect(malformed.status).toBe(401);
    const stored = await t.sql`select count(*)::int as n from api_keys where key_hash is not null`;
    expect(stored[0]?.n).toBeGreaterThanOrEqual(6);
  });

  test("a trusted proxy without X-Real-IP is reported once (log line and warn alert)", async () => {
    const lines: unknown[][] = [];
    const a = app({}, FAKE_RELAY, (...l: unknown[]) => void lines.push(l));
    await call(a, "/v1/pool", { headers: { "x-real-ip": "203.0.113.3" } });
    expect(lines.filter((l) => l[0] === "warn").length).toBe(0);
    await call(a, "/v1/pool");
    await call(a, "/v1/pool");
    await call(a, "/v1/pool", {}, "198.51.100.9");
    const warns = lines.filter((l) => l[0] === "warn" && String(l[1]).includes("X-Real-IP"));
    expect(warns.length).toBe(1);
    await until(async () => {
      const [al] = await t.sql<{ severity: string }[]>`
        select severity from api_alerts where key = 'proxyNoRealIp' and resolved_at is null`;
      return al?.severity === "warn";
    });
  });

  test("GET /v1/intents reports the relay row's mode ahead of the stored intent's", async () => {
    const id = Buffer.from("33".repeat(32), "hex");
    const owner = Buffer.from(S.alice.slice(2), "hex");
    const market = Buffer.from(S.m0.slice(2), "hex");
    await t.sql`insert into trade_intents (intent_id, owner, market, mode, intent, expires_at)
      values (${id}, ${owner}, ${market}, 'eip3009', ${jsonb(t.sql, { deadline: "4000000000" })},
        now() + interval '1 hour')`;
    await t.sql`insert into relays (intent_id, account, market, mode, utc_day, status)
      values (${id}, ${owner}, ${market}, 'permit2', current_date, 'sent')`;
    const r = (await (await call(app(), `/v1/intents/0x${"33".repeat(32)}`)).json()) as {
      data: { mode: string; relay: { status: string } };
    };
    expect([r.data.mode, r.data.relay.status]).toEqual(["permit2", "sent"]);
  });
});
