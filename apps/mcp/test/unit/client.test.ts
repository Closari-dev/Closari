import { describe, expect, test } from "bun:test";
import type { ApiClient, ApiFailure } from "../../src/api/client.ts";
import { API_CODES } from "../../src/api/client.ts";
import {
  ACCOUNT_LP,
  BUILD_EIP3009,
  INTENT_RECORD,
  MARKET,
  MARKET_DETAIL,
  OWNER,
  POOL_CLAIM,
  QUOTE,
  RELAY,
  RELAY_REFUSALS,
  relayRow,
  STATUS,
} from "../fixtures.ts";
import { apiWith, env } from "../support.ts";

const KEY = `cls_${"k".repeat(43)}`;
const SIG = `0x${"11".repeat(65)}` as const;
const ID = `0x${"00".repeat(32)}` as const;
const fail = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as ApiFailure;
  }
  throw new Error("expected a failure");
};
const buildBody = {
  market: MARKET.address,
  owner: OWNER,
  outcome: 1,
  side: "buy" as const,
  shares: "1",
  mode: "auto" as const,
};

describe("ApiClient requests (spec §5)", () => {
  test("GET paths, query strings and the envelope", async () => {
    const { api, calls } = apiWith([
      { method: "GET", path: "/v1/markets", body: env([MARKET], { nextCursor: "abc" }) },
    ]);
    const r = await api.markets({ date: "2026-11-25", ticker: "NVDA", kind: "ABOVE", limit: 20 });
    expect(r.data[0]?.address).toBe(MARKET.address);
    expect(r.nextCursor).toBe("abc");
    expect(r.meta.chainId).toBe(31337);
    const u = calls[0]?.url as URL;
    expect([
      u.searchParams.get("date"),
      u.searchParams.get("ticker"),
      u.searchParams.get("limit"),
    ]).toEqual(["2026-11-25", "NVDA", "20"]);
    expect(u.searchParams.has("state")).toBe(false);
    expect(calls[0]?.headers.get("accept")).toBe("application/json");
    expect(calls[0]?.headers.has("authorization")).toBe(false);
  });
  test("path segments are encoded; quote passes base units", async () => {
    const { api, calls } = apiWith([
      { method: "GET", path: `/v1/markets/${MARKET.address}/quote`, body: env(QUOTE) },
    ]);
    await api.quote(MARKET.address, {
      outcome: 1,
      shares: 100_000_000n,
      side: "buy",
      account: OWNER,
    });
    expect(calls[0]?.url.searchParams.get("shares")).toBe("100000000");
    expect(calls[0]?.url.searchParams.get("account")).toBe(OWNER);
    const odd = apiWith([]);
    await odd.api.settlement("A/B", "2026-11-25").catch(() => {});
    expect(odd.calls[0]?.url.pathname).toBe("/v1/settlements/A%2FB/2026-11-25");
  });
  test("POST bodies, the key and forwarded identity (D9, D11)", async () => {
    const { api, calls } = apiWith(
      [
        { method: "POST", path: "/v1/trades/build", body: env(BUILD_EIP3009) },
        { method: "POST", path: "/v1/trades/relay", body: env(RELAY) },
      ],
      { apiKey: KEY, forward: { ip: "203.0.113.9", country: "JP", region: null, asn: "64500" } },
    );
    const b = await api.buildTrade({ ...buildBody, shares: "100000000" });
    expect(b.data.intentId).toBe(BUILD_EIP3009.intentId);
    expect(calls[0]?.body).toEqual({ ...buildBody, shares: "100000000" });
    const h = calls[0]?.headers as Headers;
    expect(h.get("content-type")).toBe("application/json");
    expect(h.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(h.get("x-real-ip")).toBe("203.0.113.9");
    expect(h.get("x-closari-country")).toBe("JP");
    expect(h.has("x-closari-region")).toBe(false);
    expect(h.get("x-closari-asn")).toBe("64500");
    expect((await api.relay({ intentId: ID, signature: SIG })).data.txHash).toBe(RELAY.txHash);
  });
  test("market detail is parsed", async () => {
    const { api } = apiWith([
      { method: "GET", path: `/v1/markets/${MARKET.address}`, body: env(MARKET_DETAIL) },
    ]);
    expect((await api.market(MARKET.address)).data.live.pricesWad.length).toBe(2);
  });
});

describe("ApiClient hardening (review fix round 1)", () => {
  test("an API error code outside the catalogue shape is a bad response, with its status", async () => {
    const err = (code: string) => ({ error: { code, message: "The request failed." } });
    const { api } = apiWith([
      { method: "GET", path: "/v1/pool", status: 422, body: err("not valid") },
      { method: "GET", path: "/v1/stats", status: 500, body: err("lower_case") },
      { method: "GET", path: "/v1/status", status: 409, body: err(`A${"B".repeat(40)}`) },
      { method: "GET", path: "/v1/geo", status: 409, body: err("AB") },
    ]);
    const a = await fail(api.pool());
    expect([a.code, a.status]).toEqual(["API_BAD_RESPONSE", 422]);
    const b = await fail(api.stats());
    expect([b.code, b.status]).toEqual(["API_BAD_RESPONSE", 500]);
    const c = await fail(api.status());
    expect([c.code, c.status]).toEqual(["API_BAD_RESPONSE", 409]);
    expect((await fail(api.geo())).code).toBe("AB");
  });
  test("a timeout or abort while reading the body is API_TIMEOUT, not a bad response", async () => {
    const withBody = (json: () => Promise<unknown>) =>
      apiWith([], {
        fetch: (async () =>
          ({
            ok: true,
            status: 200,
            headers: new Headers(),
            json,
          }) as unknown as Response) as unknown as typeof fetch,
      }).api;
    const t = await fail(
      withBody(async () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      }).pool(),
    );
    expect(t.code).toBe("API_TIMEOUT");
    const a = await fail(
      withBody(async () => {
        throw new DOMException("The operation was aborted.", "AbortError");
      }).pool(),
    );
    expect(a.code).toBe("API_TIMEOUT");
  });
  test("an invalid header value is BAD_INPUT before any request, never a retried network error", async () => {
    const { api, calls } = apiWith([{ method: "GET", path: "/v1/pool", body: env({}) }], {
      apiKey: "cls_bad\nvalue",
    });
    const f = await fail(api.pool());
    expect([f.code, f.status, f.message]).toEqual(["BAD_INPUT", 0, "The tool input is not valid."]);
    expect(calls.length).toBe(0);
  });
  test("requests never follow redirects", async () => {
    let init: RequestInit | undefined;
    const { api } = apiWith([], {
      fetch: (async (_u: unknown, i?: RequestInit) => {
        init = i;
        return new Response(JSON.stringify(env({})), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch,
    });
    await api.pool();
    expect(init?.redirect).toBe("error");
  });
});

describe("ApiClient failures (spec D7, D16, D19)", () => {
  test("API errors keep code, message, details, status and Retry-After", async () => {
    const { api } = apiWith([
      {
        method: "POST",
        path: "/v1/trades/build",
        status: 451,
        body: {
          error: {
            code: "GEO_BLOCKED",
            message:
              "New positions cannot be opened from this jurisdiction through this API. Exits stay open.",
          },
        },
      },
      {
        method: "GET",
        path: "/v1/pool",
        status: 429,
        headers: { "retry-after": "12" },
        body: {
          error: { code: "RATE_LIMITED", message: "Too many requests. Wait and try again." },
        },
      },
      {
        method: "POST",
        path: "/v1/trades/relay",
        status: 422,
        body: {
          error: {
            code: "SIMULATION_REVERTED",
            message: "The transaction would revert.",
            details: { error: "Slippage" },
          },
        },
      },
    ]);
    const g = await fail(api.buildTrade(buildBody));
    expect([g.code, g.status]).toEqual(["GEO_BLOCKED", 451]);
    const r = await fail(api.pool());
    expect([r.code, r.retryAfter]).toEqual(["RATE_LIMITED", 12]);
    expect((await fail(api.relay({ intentId: ID, signature: SIG }))).details).toEqual({
      error: "Slippage",
    });
  });
  test("bad envelopes, wrong apiVersion, non-JSON bodies and bad shapes give API_BAD_RESPONSE", async () => {
    const { api } = apiWith([
      {
        method: "GET",
        path: "/v1/pool",
        body: { data: {}, meta: { apiVersion: "2", chainId: 1, indexedBlock: 1, headBlock: 1 } },
      },
      { method: "GET", path: "/v1/status", body: "<html>oops</html>" },
      {
        method: "GET",
        path: `/v1/markets/${MARKET.address}/quote`,
        body: env({ ...QUOTE, gross: "not a number" }),
      },
    ]);
    expect((await fail(api.pool())).code).toBe("API_BAD_RESPONSE");
    expect((await fail(api.status())).code).toBe("API_BAD_RESPONSE");
    expect(
      (await fail(api.quote(MARKET.address, { outcome: 1, shares: 1n, side: "buy" }))).code,
    ).toBe("API_BAD_RESPONSE");
  });
  test("network errors and timeouts never leak their text", async () => {
    const { api } = apiWith([
      { method: "GET", path: "/v1/pool", throws: "network" },
      { method: "GET", path: "/v1/stats", throws: "timeout" },
    ]);
    const n = await fail(api.pool());
    expect(n.code).toBe("API_UNREACHABLE");
    expect(n.message).not.toContain("10.9.9.9");
    expect((await fail(api.stats())).code).toBe("API_TIMEOUT");
  });
  test("reads retry once on a network error or 502/503", async () => {
    const r1 = apiWith([
      { method: "GET", path: "/v1/pool", throws: "network", times: 1 },
      { method: "GET", path: "/v1/pool", body: env({ freeCash: "1" }) },
    ]);
    expect((await r1.api.pool()).data).toEqual({ freeCash: "1" });
    expect(r1.calls.length).toBe(2);
    const r2 = apiWith([
      {
        method: "GET",
        path: "/v1/status",
        status: 503,
        body: {
          error: {
            code: "INDEXER_BEHIND",
            message: "The indexer has not reached the requested block yet.",
          },
        },
      },
    ]);
    expect((await fail(r2.api.status())).code).toBe("INDEXER_BEHIND");
    expect(r2.calls.length).toBe(2);
  });
  test("the code catalogue lists the M5a codes and the new relay codes (D28)", () => {
    expect(API_CODES.length).toBe(33); // AWAITING_OPEN left with UP/DOWN (Chainlink settlement spec C11)
    for (const c of ["RELAY_OWNER_CONTRACT", "RELAY_GAS_LIMIT", "RELAY_FEE_CAP", "INTERNAL"])
      expect(API_CODES as readonly string[]).toContain(c);
  });
  test("the new relay refusals keep code and status; the relay is never retried", async () => {
    for (const [code, status, message] of RELAY_REFUSALS) {
      const w = apiWith([
        { method: "POST", path: "/v1/trades/relay", status, body: { error: { code, message } } },
      ]);
      const f = await fail(w.api.relay({ intentId: ID, signature: SIG }));
      expect([f.code, f.status]).toEqual([code, status]);
      expect(w.calls.length).toBe(1);
    }
    const r = apiWith([
      {
        method: "GET",
        path: "/v1/pool",
        status: 503,
        body: { error: { code: "RELAY_FEE_CAP", message: "m" } },
      },
    ]);
    expect((await fail(r.api.pool())).code).toBe("RELAY_FEE_CAP");
    expect(r.calls.length).toBe(2);
  });
  test("intent, buildPoolClaim, account and status parse their shapes", async () => {
    const rec = { ...INTENT_RECORD, relay: relayRow("superseded"), extra: 1 };
    const w = apiWith([
      { method: "GET", path: `/v1/intents/${ID}`, body: env(rec) },
      { method: "POST", path: "/v1/pool/build", body: env(POOL_CLAIM) },
      { method: "GET", path: `/v1/accounts/${OWNER}`, body: env(ACCOUNT_LP("5")) },
      { method: "GET", path: "/v1/status", body: env(STATUS) },
    ]);
    expect((await w.api.intent(ID)).data.relay?.status).toBe("superseded");
    expect((await w.api.buildPoolClaim(OWNER)).data.call.value).toBe("0");
    expect(w.calls[1]?.body).toEqual({ kind: "claimWithdrawal", receiver: OWNER });
    expect((await w.api.account(OWNER)).data.lp?.owedWithdrawal).toBe("5");
    expect((await w.api.status()).data.relay?.caps?.maxGasPerTrade).toBe("900000");
    // A payload without lp or caps is still readable (the lp tool alone requires owedWithdrawal).
    const loose = apiWith([
      { method: "GET", path: `/v1/accounts/${OWNER}`, body: env({ pnl: [] }) },
      { method: "GET", path: "/v1/status", body: env({ relay: { enabled: true, paused: false } }) },
    ]);
    expect((await loose.api.account(OWNER)).data.lp).toBeUndefined();
    expect((await loose.api.status()).data.relay?.caps).toBeUndefined();
  });
  test("writes never retry", async () => {
    const runs: ((a: ApiClient) => Promise<unknown>)[] = [
      (a) => a.relay({ intentId: ID, signature: SIG }),
      (a) => a.buildTrade(buildBody),
      (a) => a.buildClaims(OWNER),
      (a) => a.createKey(),
    ];
    for (const run of runs) {
      const w = apiWith([
        { method: "POST", path: "/v1/trades/relay", throws: "network" },
        { method: "POST", path: "/v1/trades/build", throws: "network" },
        { method: "POST", path: "/v1/claims/build", throws: "network" },
        { method: "POST", path: "/v1/keys", throws: "network" },
      ]);
      expect((await fail(run(w.api))).code).toBe("API_UNREACHABLE");
      expect(w.calls.length).toBe(1);
    }
  });
});
