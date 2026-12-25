// One builder for the site's security headers (spec 9.4): the Vite plugin, the preview servers and the
// nginx file all come from here, so the policy cannot drift between them.
import { createHash } from "node:crypto";

/** 'sha256-<base64>' for every inline <script> without src, hashing its exact text content. */
export function inlineScriptHashes(html) {
  const out = [];
  for (const m of String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    out.push(`sha256-${createHash("sha256").update(m[2]).digest("base64")}`);
  }
  return out;
}

function connectSources(live) {
  const api = new URL(live.apiUrl);
  const nodes = [live.rpcUrl, live.fallbackRpcUrl].filter(Boolean).map((u) => new URL(u).origin);
  const ws = `${api.protocol === "https:" ? "wss:" : "ws:"}//${api.host}`;
  return ["'self'", api.origin, ws, ...nodes].filter((v, i, a) => a.indexOf(v) === i);
}

/** live: { apiUrl, rpcUrl, fallbackRpcUrl? } | null. With meta: true, frame-ancestors is left out. */
export function contentSecurityPolicy(live, scriptHashes, opts = { meta: false }) {
  const scripts = ["'self'", ...scriptHashes.map((h) => `'${h}'`)];
  const directives = [
    "default-src 'self'",
    `script-src ${scripts.join(" ")}`,
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${live ? connectSources(live).join(" ") : "'self'"}`,
  ];
  if (!opts.meta) directives.push("frame-ancestors 'none'");
  directives.push(
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "worker-src 'none'",
  );
  if (live && new URL(live.apiUrl).protocol === "https:" && new URL(live.rpcUrl).protocol === "https:")
    directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

/** Header name -> value. */
export function securityHeaders(live, scriptHashes) {
  return {
    "Content-Security-Policy": contentSecurityPolicy(live, scriptHashes),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}

/** nginx lines: `add_header Name "value" always;`, one per header, joined with "\n". */
export function nginxHeaders(headers) {
  return Object.entries(headers)
    .map(([k, v]) => {
      if (/["\\$]/.test(v)) throw new Error(`header ${k} has a character unsafe in an nginx string`);
      return [k, v];
    })
    .map(([k, v]) => `add_header ${k} "${v}" always;`)
    .join("\n");
}
