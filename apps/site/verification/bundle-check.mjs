// Checks the built site in apps/site/dist (spec B1, B24).
//   node apps/site/verification/bundle-check.mjs          paper build: one JS chunk, no wallet or viem code,
//                                                         and a CSP whose connect-src is 'self' only
//   node apps/site/verification/bundle-check.mjs --live   live build: the proof verifier is only in a chunk
//                                                         loaded on demand, never with the first page
//   node apps/site/verification/bundle-check.mjs --mainnet   a live build for Base: as --live, and in no file anything
//                                                         of the test network (its strip, its faucet), nor the
//                                                         names of the chain and the coin that Base and USDC replaced
// All: no server code (hono, tRPC, zod) in any chunk. The site imports the API's types only (src/live/api/types.ts).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const dist = new URL("../dist/", import.meta.url);
const mainnet = process.argv.includes("--mainnet");
const live = mainnet || process.argv.includes("--live");
const html = readFileSync(new URL("index.html", dist), "utf8");
const assets = new URL("assets/", dist);
const chunks = readdirSync(assets).filter((f) => f.endsWith(".js"));
const text = new Map(chunks.map((f) => [f, readFileSync(new URL(f, assets), "utf8")]));

const entries = [...html.matchAll(/<script[^>]*\ssrc="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]);
assert.equal(entries.length, 1, `one entry script in index.html, found ${entries.length}`);
const entry = entries[0];
assert.ok(text.has(entry), `the entry ${entry} is in dist/assets`);

// String literals each library carries in its runtime code (minification keeps them).
const SERVER_MARKERS = [
  ["hono", "next() called multiple times"],
  ["hono", "This context has no ExecutionContext"],
  ["tRPC", "TRPCError"],
  ["zod", "ZodError"],
  ["zod", "$ZodType"],
];
for (const [f, js] of text) {
  for (const [lib, marker] of SERVER_MARKERS) {
    assert.ok(!js.includes(marker), `${f} carries ${lib} code (${marker})`);
  }
}

// The words of src/app/TestNetwork.tsx and src/live/faucet.ts. The check must be able to fail, so a build for the test
// network has to carry them.
const TEST_NETWORK = ["Real prices, test money", "Get test money", "The faucet does not answer"];
if (live) {
  for (const words of TEST_NETWORK) {
    const holders = chunks.filter((f) => text.get(f).includes(words));
    if (mainnet) assert.equal(holders.length, 0, `"${words}" is in a build for Base: ${holders.join(", ")}`);
    else assert.ok(holders.length > 0, `"${words}" is missing from the test network's build`);
  }
}

// Base and USDC took the place of another chain and its coin on 2026-12-25. What is left of the coin's old name is not
// copy: the getter `USDG()`, which the contracts keep, and one code of the API.
const OLD_NAMES = /[Rr]obinhood|ROBINHOOD|\b4663\b|\b46630\b|\bUSDG|Global Dollar|[Pp]axos|[Bb]lockscout/;
const OLD_IDENTIFIERS = [/(["'`])USDG\1/g, /`USDG\(\)`/g, /\bUSDG_MODE_CHANGED\b/g];
const withoutIdentifiers = (s) => OLD_IDENTIFIERS.reduce((t, id) => t.replace(id, ""), s);
if (mainnet) {
  const files = readdirSync(dist, { recursive: true }).map(String);
  assert.deepEqual(files.filter((f) => OLD_NAMES.test(f)), [], "no file is named after the old chain");
  for (const f of files.filter((n) => /\.(js|css|html|json|conf|svg|txt|xml|webmanifest)$/.test(n))) {
    const s = withoutIdentifiers(readFileSync(new URL(f.replaceAll("\\", "/"), dist), "utf8"));
    const at = s.search(OLD_NAMES);
    assert.equal(at, -1, `${f} still says: ${s.slice(Math.max(0, at - 60), at + 60)}`);
  }
  const app = [...text.values()].join("");
  for (const word of ["Base", "USDC", "https://basescan.org"])
    assert.ok(app.includes(word), `"${word}" is missing from the build for Base`);
  // LAUNCH_STOCKS in packages/core/src/chain.ts. Without the reader contract's address a stock cannot be bought.
  const missing = [...app.matchAll(/symbol:"(\w+)",token:"0x[0-9a-fA-F]{40}",view:null/g)].map((m) => m[1]);
  if (missing.length > 0)
    console.log(`NOT READY FOR THE LAUNCH: no reader contract (view) for ${[...new Set(missing)].join(", ")}`);
}

if (!live) {
  assert.equal(chunks.length, 1, `the paper build has one JS chunk, found ${chunks.join(", ")}`);
  const js = text.get(entry);
  assert.ok(!/eip6963/i.test(js), "no EIP-6963 wallet discovery in the paper build");
  assert.ok(!js.includes("viem@"), "no viem in the paper build");
  const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1];
  assert.ok(csp, "index.html carries the CSP meta");
  const connect = csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("connect-src"));
  assert.equal(connect, "connect-src 'self'", "the paper CSP connects to 'self' only");
  console.log(`paper bundle ok: ${entry}, connect-src 'self', no server code`);
} else {
  // The prefix of core's verifier id (VERIFIER_VERSION in packages/core/src/proof/chainlink.ts, "core-chainlink-<n>"),
  // a string only the proof verifier carries; the prefix survives a version bump.
  const MARKER = "core-chainlink-";
  // Static imports only (`from"./x.js"`, `import"./x.js"`); `import("./x.js")` loads on demand.
  const staticDeps = (f) =>
    [...(text.get(f) ?? "").matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)].map((m) => m[1]);
  const preloaded = [...html.matchAll(/<link[^>]*rel="modulepreload"[^>]*href="\/assets\/([^"]+)"/g)];
  const first = new Set([entry, ...preloaded.map((m) => m[1])]);
  // A Set visits what is added while it is iterated: this walks the static import graph.
  for (const f of first) for (const d of staticDeps(f)) first.add(d);
  const holders = chunks.filter((f) => text.get(f).includes(MARKER));
  assert.ok(holders.length > 0, "the proof verifier is in the live build");
  for (const f of holders) {
    assert.ok(!first.has(f), `the verifier chunk ${f} is not loaded with the first page`);
  }
  console.log(
    `${mainnet ? "Base" : "live"} bundle ok: verifier in ${holders.join(", ")}, first page ${first.size} chunks, no server code`,
  );
}
