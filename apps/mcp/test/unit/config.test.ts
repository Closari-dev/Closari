import { describe, expect, test } from "bun:test";
import { ServiceConfigError } from "@closari/service";
import { loadMcpConfig } from "../../src/config.ts";

const KEY = `cls_${"A".repeat(43)}`;

describe("config (spec §9)", () => {
  test("stdio defaults", () => {
    const c = loadMcpConfig({}, "stdio");
    expect(c.apiUrl).toBe("http://127.0.0.1:18620");
    expect([c.apiKey, c.timeoutMs, c.builder]).toEqual([null, 15_000, null]);
    expect(c.outHeaders).toEqual({
      country: "x-closari-country",
      region: "x-closari-region",
      asn: "x-closari-asn",
    });
  });
  test("http defaults", () => {
    const c = loadMcpConfig({}, "http");
    expect([c.host, c.port]).toEqual(["127.0.0.1", 18640]);
    expect(c.trustedProxyCidrs.length).toBe(2);
    expect(c.allowedHosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(c.allowedOrigins).toEqual(["localhost", "127.0.0.1", "[::1]"]);
  });
  test("values are read and normalised", () => {
    const c = loadMcpConfig(
      {
        CLOSARI_API_URL: "https://api.example.test/",
        CLOSARI_API_KEY: KEY,
        CLOSARI_API_TIMEOUT_MS: "5000",
        CLOSARI_BUILDER: "0x00000000000000000000000000000000000000aa",
      },
      "stdio",
    );
    expect(c.apiUrl).toBe("https://api.example.test");
    expect(c.apiKey).toBe(KEY);
    expect(c.timeoutMs).toBe(5000);
    expect(c.builder).toBe("0x00000000000000000000000000000000000000AA");
    const h = loadMcpConfig(
      {
        MCP_PORT: "18805",
        MCP_TRUSTED_PROXY_CIDRS: "10.0.0.0/8",
        MCP_COUNTRY_HEADER: "CF-IPCountry",
        API_COUNTRY_HEADER: "X-Country",
        MCP_ALLOWED_HOSTS: "mcp.example.test, localhost",
        MCP_ALLOWED_ORIGINS: "app.example.test",
      },
      "http",
    );
    expect(h.port).toBe(18805);
    expect(h.inHeaders.country).toBe("cf-ipcountry");
    expect(h.outHeaders.country).toBe("x-country");
    expect(h.allowedHosts).toEqual(["mcp.example.test", "localhost"]);
    expect(h.allowedOrigins).toEqual(["app.example.test"]);
  });
  test("every problem is collected; values never appear in the message", () => {
    let err: unknown;
    try {
      loadMcpConfig(
        {
          CLOSARI_API_URL: "ftp://secret-host",
          CLOSARI_API_KEY: "cls_short-secret",
          CLOSARI_BUILDER: "0x12",
          CLOSARI_API_TIMEOUT_MS: "-1",
        },
        "stdio",
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ServiceConfigError);
    const m = (err as Error).message;
    for (const k of [
      "CLOSARI_API_URL",
      "CLOSARI_API_KEY",
      "CLOSARI_BUILDER",
      "CLOSARI_API_TIMEOUT_MS",
    ])
      expect(m).toContain(k);
    expect(m).not.toContain("secret");
  });
  test("http refuses a server-wide key, bad CIDRs and bad ports (D11)", () => {
    expect(() => loadMcpConfig({ CLOSARI_API_KEY: KEY }, "http")).toThrow(/CLOSARI_API_KEY/);
    expect(() => loadMcpConfig({ MCP_TRUSTED_PROXY_CIDRS: "10.0.0.0/40" }, "http")).toThrow(
      /MCP_TRUSTED_PROXY_CIDRS/,
    );
    expect(() => loadMcpConfig({ MCP_PORT: "70000" }, "http")).toThrow(/MCP_PORT/);
  });
});
