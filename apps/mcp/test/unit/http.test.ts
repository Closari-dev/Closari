import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadMcpConfig } from "../../src/config.ts";
import {
  CALLER_HEADER,
  callerOf,
  createHttpApp,
  decodeCaller,
  encodeCaller,
} from "../../src/http.ts";
import { GEO_OPEN } from "../fixtures.ts";
import { startStubApi } from "../stub-api.ts";
import { env } from "../support.ts";

const KEY = `cls_${"Z".repeat(43)}`;
const cfg = (e: Record<string, string> = {}) =>
  loadMcpConfig({ CLOSARI_API_URL: "http://127.0.0.1:18811", ...e }, "http");
const req = (h: Record<string, string>) =>
  new Request("http://127.0.0.1:18810/mcp", { headers: h });

describe("caller identity (spec D9, D11)", () => {
  test("trusted peer: forwarded IP and geo headers are used", () => {
    const c = callerOf(
      req({
        "x-real-ip": "203.0.113.9",
        "x-closari-country": "jp",
        "x-closari-region": "jp-13",
        "x-closari-asn": "AS64500",
        authorization: `Bearer ${KEY}`,
      }),
      "127.0.0.1",
      cfg(),
    );
    expect(c).toEqual({
      ip: "203.0.113.9",
      country: "JP",
      region: "JP-13",
      asn: "64500",
      apiKey: KEY,
    });
  });
  test("X-Forwarded-For alone is ignored: the peer is used", () => {
    expect(
      callerOf(req({ "x-forwarded-for": "198.51.100.4, 10.0.0.1" }), "::ffff:127.0.0.1", cfg()).ip,
    ).toBe("127.0.0.1");
  });
  test("an X-Real-IP that is not an address falls back to the peer", () => {
    for (const bad of ["not-an-ip", "203.0.113.9, 10.0.0.1", "203.0.113.9:80", "999.1.1.1"])
      expect(callerOf(req({ "x-real-ip": bad }), "127.0.0.1", cfg()).ip).toBe("127.0.0.1");
    expect(callerOf(req({ "x-real-ip": "2001:db8::9" }), "127.0.0.1", cfg()).ip).toBe(
      "2001:db8::9",
    );
  });
  test("an empty or missing peer address is refused with 400", async () => {
    const a = createHttpApp(cfg(), { log: () => {} });
    for (const peer of [null, { address: "" }]) {
      const r = await a.fetch(req({}), { requestIP: () => peer });
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "no peer address" });
    }
    await a.close();
  });
  test("untrusted peer: the peer address and no geo header", () => {
    const c = callerOf(
      req({ "x-real-ip": "203.0.113.9", "x-closari-country": "JP" }),
      "198.51.100.7",
      cfg(),
    );
    expect(c).toEqual({ ip: "198.51.100.7", country: null, region: null, asn: null, apiKey: null });
  });
  test("a malformed key is not forwarded", () => {
    expect(callerOf(req({ authorization: "Bearer nope" }), "127.0.0.1", cfg()).apiKey).toBeNull();
  });
  test("custom incoming header names", () => {
    expect(
      callerOf(
        req({ "cf-ipcountry": "DE" }),
        "127.0.0.1",
        cfg({ MCP_COUNTRY_HEADER: "CF-IPCountry" }),
      ).country,
    ).toBe("DE");
  });
  test("encode and decode round-trip; garbage decodes to null", () => {
    const c = { ip: "203.0.113.9", country: "JP", region: null, asn: null, apiKey: null };
    expect(decodeCaller(encodeCaller(c))).toEqual(c);
    expect(decodeCaller("%%%")).toBeNull();
    expect(decodeCaller(null)).toBeNull();
  });
});

describe("Streamable HTTP transport (spec D17)", () => {
  const api = startStubApi(18811, [{ method: "GET", path: "/v1/geo", body: env(GEO_OPEN) }]);
  const app = createHttpApp(cfg(), { log: () => {} });
  let server: ReturnType<typeof Bun.serve>;
  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 18810,
      idleTimeout: 120,
      fetch: (r, s) => app.fetch(r, s),
    });
  });
  afterAll(async () => {
    await app.close();
    server.stop(true);
    api.stop();
  });

  test("the official client lists tools and calls one; identity reaches the API; a spoofed caller header is replaced", async () => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1:18810/mcp"), {
        requestInit: {
          headers: {
            authorization: `Bearer ${KEY}`,
            "x-real-ip": "203.0.113.9",
            "x-closari-country": "JP",
            [CALLER_HEADER]: encodeCaller({
              ip: "192.0.2.1",
              country: "ZZ",
              region: null,
              asn: null,
              apiKey: null,
            }),
          },
        },
      }),
    );
    expect((await client.listTools()).tools.length).toBe(17);
    expect(
      (await client.callTool({ name: "closari_check_access", arguments: {} })).isError,
    ).toBeFalsy();
    const h = api.calls.at(-1)?.headers as Headers;
    expect(h.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(h.get("x-real-ip")).toBe("203.0.113.9");
    expect(h.get("x-closari-country")).toBe("JP");
    expect(h.has(CALLER_HEADER)).toBe(false);
    await client.close();
  });
  test("healthz, unknown paths, a foreign Host or Origin, and the body cap", async () => {
    const peer = { requestIP: () => ({ address: "127.0.0.1" }) };
    expect((await fetch("http://127.0.0.1:18810/healthz")).status).toBe(200);
    expect((await fetch("http://127.0.0.1:18810/other")).status).toBe(404);
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const origin = await fetch("http://127.0.0.1:18810/mcp", {
      method: "POST",
      headers: { ...headers, origin: "https://evil.example" },
      body,
    });
    expect(origin.status).toBe(403);
    const host = await app.fetch(
      new Request("http://evil.example/mcp", {
        method: "POST",
        headers: { ...headers, host: "evil.example" },
        body,
      }),
      peer,
    );
    expect(host.status).toBe(403);
    expect(await host.text()).toContain("Host");
    const big = await fetch("http://127.0.0.1:18810/mcp", {
      method: "POST",
      headers,
      body: "x".repeat(300_000),
    });
    expect(big.status).toBe(413);
  });
});
