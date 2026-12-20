import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  contentSecurityPolicy,
  inlineScriptHashes,
  nginxHeaders,
  securityHeaders,
} from "../../security-headers.mjs";

const hash = "sha256-abc=";
const PAPER = [
  "default-src 'self'",
  `script-src 'self' '${hash}'`,
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "worker-src 'none'",
].join("; ");

describe("contentSecurityPolicy", () => {
  test("paper policy is the full expected string", () => {
    expect(contentSecurityPolicy(null, [hash])).toBe(PAPER);
  });
  test("live http devnet connect-src, no upgrade-insecure-requests", () => {
    const p = contentSecurityPolicy(
      { apiUrl: "http://127.0.0.1:18702", rpcUrl: "http://127.0.0.1:18701" },
      [hash],
    );
    expect(p).toContain(
      "connect-src 'self' http://127.0.0.1:18702 ws://127.0.0.1:18702 http://127.0.0.1:18701;",
    );
    expect(p).not.toContain("upgrade-insecure-requests");
  });
  test("https gives wss and upgrade-insecure-requests", () => {
    const p = contentSecurityPolicy(
      { apiUrl: "https://api.example.test", rpcUrl: "https://rpc.example.test" },
      [hash],
    );
    expect(p).toContain(
      "connect-src 'self' https://api.example.test wss://api.example.test https://rpc.example.test;",
    );
    expect(p.endsWith("; upgrade-insecure-requests")).toBe(true);
  });
  test("connect-src is de-duplicated", () => {
    const p = contentSecurityPolicy(
      { apiUrl: "https://a.example.test", rpcUrl: "https://a.example.test" },
      [hash],
    );
    expect(p).toContain("connect-src 'self' https://a.example.test wss://a.example.test;");
  });
  test("meta variant has no frame-ancestors", () => {
    expect(contentSecurityPolicy(null, [hash], { meta: true })).not.toContain("frame-ancestors");
    expect(contentSecurityPolicy(null, [hash], { meta: true })).toContain("base-uri 'self'");
  });
});

describe("inlineScriptHashes", () => {
  test("hashes the one inline script in index.html", () => {
    const html = readFileSync("apps/site/index.html", "utf8");
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    const want = `sha256-${createHash("sha256")
      .update(m?.[1] ?? "")
      .digest("base64")}`;
    expect(inlineScriptHashes(html)).toEqual([want]);
  });
  test("ignores scripts with src", () => {
    expect(inlineScriptHashes('<script type="module" src="/a.js"></script>')).toEqual([]);
  });
});

describe("headers", () => {
  const h = securityHeaders(null, [hash]);
  test("the fixed set", () => {
    expect(h["Content-Security-Policy"]).toBe(PAPER);
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["Referrer-Policy"]).toBe("no-referrer");
    expect(h["Permissions-Policy"]).toBe(
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    );
    expect(h["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    expect(h["Cross-Origin-Resource-Policy"]).toBe("same-origin");
  });
  test("nginx lines", () => {
    const lines = nginxHeaders(h).split("\n");
    expect(lines).toHaveLength(Object.keys(h).length);
    for (const l of lines) expect(l).toMatch(/^add_header [A-Za-z-]+ ".*" always;$/);
  });
});

describe("shared-host nginx snapshot", () => {
  test("every script hash in the nginx file matches the inline script in index.html", () => {
    const nginx = readFileSync("infra/shared-host/nginx-closari.conf", "utf8");
    const found = nginx.match(/sha256-[A-Za-z0-9+/=]+/g) ?? [];
    const want = inlineScriptHashes(readFileSync("apps/site/index.html", "utf8"));
    expect(found.length).toBeGreaterThan(0);
    for (const h of found) expect(want).toContain(h);
    expect(new Set(found)).toEqual(new Set(want));
  });
});

describe("infra/Caddyfile", () => {
  test("serves the paper build's headers verbatim (M10)", () => {
    const html = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
    const caddy = readFileSync(new URL("../../../../infra/Caddyfile", import.meta.url), "utf8");
    const headers = securityHeaders(null, inlineScriptHashes(html));
    for (const [k, v] of Object.entries(headers)) expect(caddy).toContain(`${k} "${v}"`);
    expect(caddy).toContain("dist/security-headers.conf");
  });
});
