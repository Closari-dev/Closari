// How many requests a second does an RPC take from this computer? By hand, on the host that will ask it, before
// RPC_MAX_PER_SECOND is set. It only reads, sends about 700 small requests, and stops at the earliest refusal.
//
//   RPC_URL=https://... bun run api:rpc-limit
import { createPublicClient, http, parseAbi } from "viem";

const url = process.env.RPC_URL;
if (!url) {
  console.error("usage: RPC_URL=... bun run api:rpc-limit");
  process.exit(1);
}
const STEPS = [5, 10, 20, 35];
const STEP_S = 10;

const post = (body: object) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });

// The API packs up to 60 reads into one eth_call without a contract of its own. Does this RPC take that?
const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 8_000 }) });
const abi = parseAbi(["function getChainId() view returns (uint256)"]);
const packed = await client
  .multicall({
    contracts: Array.from({ length: 60 }, () => ({
      address: "0xcA11bde05977b3631167028862bE2a173976CA11" as const,
      abi,
      functionName: "getChainId" as const,
    })),
    deployless: true,
    allowFailure: true,
    batchSize: Number.MAX_SAFE_INTEGER,
  })
  .then(
    (r) => {
      const n = r.filter((x) => x.status === "success").length;
      return n
        ? `taken, ${n} of 60 answered`
        : "NO ANSWER: the API's shared reads would not work here";
    },
    (e) => `not taken (${e instanceof Error ? e.name : "unknown"})`,
  );
console.log(`60 reads in one eth_call: ${packed}`);

for (const perSecond of STEPS) {
  const took: number[] = [];
  const bad = new Map<string, number>();
  const all: Promise<void>[] = [];
  for (let i = 0; i < perSecond * STEP_S && bad.size === 0; i++) {
    const t = performance.now();
    all.push(
      post({ jsonrpc: "2.0", id: i, method: "eth_blockNumber", params: [] }).then(
        async (r) => {
          const text = await r.text();
          took.push(performance.now() - t);
          const code = /"error":\s*\{[^}]*"code":\s*(-?\d+)/.exec(text)?.[1];
          const what = r.ok ? (code ? `error ${code}` : null) : `HTTP ${r.status}`;
          if (what) bad.set(what, (bad.get(what) ?? 0) + 1);
        },
        (e) => {
          const what = e instanceof Error ? e.name : "unknown";
          bad.set(what, (bad.get(what) ?? 0) + 1);
        },
      ),
    );
    await Bun.sleep(1_000 / perSecond);
  }
  await Promise.all(all);
  took.sort((a, b) => a - b);
  const p = (q: number) => Math.round(took[Math.floor(took.length * q)] ?? 0);
  const refused = [...bad].map(([k, n]) => `${n} x ${k}`).join(", ") || "none";
  console.log(
    `${perSecond} a second: ${took.length} answers, p50 ${p(0.5)} ms, p95 ${p(0.95)} ms, refused: ${refused}`,
  );
  if (bad.size) {
    console.log("Set RPC_MAX_PER_SECOND well below this.");
    break;
  }
}
