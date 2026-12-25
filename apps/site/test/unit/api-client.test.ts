import { describe, expect, test } from "bun:test";
import type { Hex } from "viem";
import { ApiError, createApiClient, errorText, listMarkets } from "../../src/live/api/client.ts";
import errorGeo from "../fixtures/api/error-geo.json" with { type: "json" };
import errorRelayFeeCap from "../fixtures/api/error-relay-fee-cap.json" with { type: "json" };
import intent from "../fixtures/api/intent.json" with { type: "json" };
import markets from "../fixtures/api/markets.json" with { type: "json" };
import pool from "../fixtures/api/pool.json" with { type: "json" };

type Call = { url: string; init: RequestInit };
function stub(respond: () => Promise<Response> | Response) {
  const calls: Call[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(respond());
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const A = "0x1111111111111111111111111111111111111111" as const;

describe("api client", () => {
  test("markets builds the query and returns the envelope", async () => {
    const s = stub(() => json(markets));
    const c = createApiClient("http://x", { fetch: s.fetchFn });
    const r = await c.markets({ state: "TRADING", ticker: "NVDA" });
    expect(s.calls[0]?.url).toBe("http://x/v1/markets?state=TRADING&ticker=NVDA");
    expect(s.calls[0]?.init.credentials).toBe("omit");
    expect(s.calls[0]?.init.cache).toBe("no-store");
    expect(s.calls[0]?.init.redirect).toBe("error");
    expect(r.data).toHaveLength(14); // 7 per token (C13: six strikes and one range)
  });

  test("undefined query values are skipped", async () => {
    const s = stub(() => json(markets));
    await createApiClient("http://x", { fetch: s.fetchFn }).markets({ date: undefined });
    expect(s.calls[0]?.url).toBe("http://x/v1/markets");
  });

  test("quote query carries shares as a decimal string", async () => {
    const s = stub(() => json({ data: {}, meta: {} }));
    const c = createApiClient("http://x", { fetch: s.fetchFn });
    await c.quote(A, { outcome: 1, shares: 100_000_000n, side: "sell", account: A });
    expect(s.calls[0]?.url).toBe(
      `http://x/v1/markets/${A}/quote?outcome=1&shares=100000000&side=sell&account=${A}`,
    );
  });

  test("settlement path", async () => {
    const s = stub(() => json({ data: {}, meta: {} }));
    await createApiClient("http://x", { fetch: s.fetchFn }).settlement("NVDA", "2026-11-25");
    expect(s.calls[0]?.url).toBe("http://x/v1/settlements/NVDA/2026-11-25");
  });

  test("intent status path and envelope", async () => {
    const s = stub(() => json(intent));
    const id = intent.data.intentId as Hex;
    const r = await createApiClient("http://x", { fetch: s.fetchFn }).intent(id);
    expect(s.calls[0]?.url).toBe(`http://x/v1/intents/${id}`);
    expect(s.calls[0]?.init.method).toBe("GET");
    expect(r.data.relay?.status).toBe("sent");
    expect(r.data.executed).toBe(false);
  });

  test("path segments are encoded", async () => {
    const s = stub(() => json({ data: {}, meta: {} }));
    await createApiClient("http://x", { fetch: s.fetchFn }).settlement("A/B", "2026-11-25");
    expect(s.calls[0]?.url).toBe("http://x/v1/settlements/A%2FB/2026-11-25");
  });

  test("451 with the geo body throws GEO_BLOCKED", async () => {
    const s = stub(() => json(errorGeo, 451));
    const c = createApiClient("http://x", { fetch: s.fetchFn });
    const e = await c.pool().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe("GEO_BLOCKED");
    expect((e as ApiError).status).toBe(451);
    expect(errorText(e)).toBe("New positions are not available from your region.");
    expect(errorText(e)).not.toContain("Not available in your region.");
  });

  test.each([
    [
      "RELAY_OWNER_CONTRACT",
      422,
      "This account has code of its own (a smart wallet), and USDC may refuse its signature. Review a new quote: the order then goes from your wallet as a normal transaction.",
    ],
    [
      "RELAY_GAS_LIMIT",
      422,
      "This order needs more gas than the relay allows. Send from your wallet instead.",
    ],
    [
      "RELAY_FEE_CAP",
      503,
      "Network fees are above the relay's limit right now. Try again later, or send from your wallet.",
    ],
  ])("%s maps to its code, status and fixed sentence", async (code, status, text) => {
    const body =
      code === "RELAY_FEE_CAP"
        ? errorRelayFeeCap
        : { error: { code, message: "server words", details: {} } };
    const s = stub(() => json(body, status));
    const c = createApiClient("http://x", { fetch: s.fetchFn });
    const e = await c
      .relay({ intentId: `0x${"11".repeat(32)}` as Hex, signature: "0x00" })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).code).toBe(code as never);
    expect((e as ApiError).status).toBe(status);
    expect(errorText(e)).toBe(text);
    expect(errorText(e)).not.toContain("server words");
  });

  test("a 500 HTML body gives BAD_RESPONSE", async () => {
    const s = stub(() => new Response("<html>oops</html>", { status: 500 }));
    const e = await createApiClient("http://x", { fetch: s.fetchFn })
      .pool()
      .catch((x: unknown) => x);
    expect((e as ApiError).code).toBe("BAD_RESPONSE");
    expect((e as ApiError).status).toBe(500);
  });

  test("a rejecting fetch gives NETWORK", async () => {
    const fetchFn = (() => Promise.reject(new TypeError("down"))) as unknown as typeof fetch;
    const e = await createApiClient("http://x", { fetch: fetchFn })
      .pool()
      .catch((x: unknown) => x);
    expect((e as ApiError).code).toBe("NETWORK");
    expect(errorText(e)).toBe("The Closari API could not be reached.");
  });

  test("a hung fetch gives TIMEOUT", async () => {
    const fetchFn = (() => new Promise(() => {})) as unknown as typeof fetch;
    const e = await createApiClient("http://x", { fetch: fetchFn, timeoutMs: 20 })
      .pool()
      .catch((x: unknown) => x);
    expect((e as ApiError).code).toBe("TIMEOUT");
  });

  test("build posts JSON with content-type", async () => {
    const s = stub(() => json({ data: {}, meta: {} }));
    const body = { market: A, owner: A, outcome: 0, side: "buy" as const, shares: "1" };
    await createApiClient("http://x", { fetch: s.fetchFn }).build(body);
    const call = s.calls[0];
    expect(call?.url).toBe("http://x/v1/trades/build");
    expect(call?.init.method).toBe("POST");
    expect(new Headers(call?.init.headers).get("content-type")).toBe("application/json");
    expect(call?.init.body).toBe(JSON.stringify(body));
  });

  test("only linkKey sends authorization", async () => {
    const s = stub(() => json(pool));
    const c = createApiClient("http://x", { fetch: s.fetchFn });
    await c.pool();
    expect(new Headers(s.calls[0]?.init.headers).get("authorization")).toBeNull();
    const s2 = stub(() => json({ data: {}, meta: {} }));
    await createApiClient("http://x", { fetch: s2.fetchFn }).linkKey("cls_x", {
      account: A,
      issuedAt: 1,
      signature: "0x00",
    });
    const h = new Headers(s2.calls[0]?.init.headers);
    expect(h.get("authorization")).toBe("Bearer cls_x");
    expect(s2.calls[0]?.url).toBe("http://x/v1/keys/link");
  });

  test("a 200 without meta gives BAD_RESPONSE", async () => {
    const s = stub(() => json({ data: {} }));
    const e = await createApiClient("http://x", { fetch: s.fetchFn })
      .pool()
      .catch((x: unknown) => x);
    expect((e as ApiError).code).toBe("BAD_RESPONSE");
  });

  test("errorText sentences", () => {
    const t = (code: ConstructorParameters<typeof ApiError>[0], d?: Record<string, unknown>) =>
      errorText(new ApiError(code, 400, "server words", d));
    expect(t("MARKET_HALTED")).toBe("Trading has ended for this market.");
    // The server's error name is never shown raw: a known name gets its fixed sentence.
    expect(t("SIMULATION_REVERTED", { error: "Slippage" })).toBe(
      "The price moved past your limit. Review the new quote.",
    );
    expect(t("SIMULATION_REVERTED", { error: "NotResolved" })).toBe(
      "The transaction would fail (NotResolved).",
    );
    for (const error of ["<b>Halted</b>", "Visit evil.example", 42, undefined]) {
      expect(t("SIMULATION_REVERTED", { error })).toBe("The transaction would fail.");
    }
    expect(t("INTERNAL")).toBe("The request could not be completed.");
    expect(errorText(new Error("x"))).toBe("The request could not be completed.");
  });
});

describe("listMarkets", () => {
  test("follows the cursor at the page limit, and stops at the page cap", async () => {
    const page = (n: number, nextCursor: string | null) => ({
      data: markets.data.slice(n, n + 2),
      nextCursor,
      meta: markets.meta,
    });
    const pages = [page(0, "c1"), page(2, "c2"), page(4, null)];
    let i = 0;
    const s = stub(() => json(pages[i++]));
    const c = createApiClient("http://x", { fetch: s.fetchFn });
    const all = await listMarkets(c, { state: "TRADING" });
    expect(all.map((m) => m.address as string)).toEqual(
      markets.data.slice(0, 6).map((m) => m.address),
    );
    expect(s.calls.map((x) => x.url)).toEqual([
      "http://x/v1/markets?state=TRADING&limit=500",
      "http://x/v1/markets?state=TRADING&limit=500&cursor=c1",
      "http://x/v1/markets?state=TRADING&limit=500&cursor=c2",
    ]);
    i = 0;
    const capped = stub(() => json(page(0, "again")));
    const warns: unknown[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => warns.push(a);
    try {
      const few = await listMarkets(createApiClient("http://x", { fetch: capped.fetchFn }), {}, 3);
      expect(few).toHaveLength(6);
      expect(capped.calls).toHaveLength(3);
      expect(warns).toEqual([["markets: stopped at 3 pages; later pages not read"]]);
    } finally {
      console.warn = orig;
    }
  });
});
