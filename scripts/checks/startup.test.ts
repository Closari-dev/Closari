import { describe, expect, test } from "bun:test";
import { join } from "node:path";

// An RPC URL can hold a provider key, and a database URL holds a password. Every process that takes one is started
// here with made-up values, against a closed local port and with a URL that does not parse. It must say what failed in
// one line, end with exit code 1 and print neither value. What the services do once the database answers is tested
// with Postgres: startup.test.ts in apps/indexer/test/db and apps/api/test/db.
const ROOT = join(import.meta.dir, "..", "..");
const madeUp = (name: string) => name + crypto.randomUUID().replaceAll("-", "");
const RPC_KEY = madeUp("rpckey");
const DB_PASSWORD = madeUp("dbpassword");
const SIGNER = madeUp(crypto.randomUUID().replaceAll("-", ""));
const CONTRACT = "0x00000000000000000000000000000000000000fa";

type Urls = { rpc: string; db: string };
/** Nothing listens on port 1. */
const CLOSED: Urls = {
  rpc: `http://127.0.0.1:1/v2/${RPC_KEY}`,
  db: `postgres://closari:${DB_PASSWORD}@127.0.0.1:1/closari`,
};
const MALFORMED: Urls = {
  rpc: `http//127.0.0.1:1/v2/${RPC_KEY}`,
  db: `postgres://closari:${DB_PASSWORD}@127.0.0.1:port/closari`,
};

const envOf = (u: Urls): Record<string, string> => ({
  RPC_URL: u.rpc,
  RPC_4663: u.rpc,
  DATABASE_URL: u.db,
  FACTORY_ADDRESS: CONTRACT,
  START_BLOCK: "1",
  KEEPER_PRIVATE_KEY: `0x${SIGNER}`,
  CLOSARI_RPC_URL: u.rpc,
  CLOSARI_FACTORY: CONTRACT,
  CLOSARI_API_URL: "http://127.0.0.1:1",
  CLOSARI_MODE: "recovery",
});

const start = (file: string, args: readonly string[], env: Record<string, string>) =>
  Bun.spawn([process.execPath, "run", join(ROOT, file), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

const expectNoSecret = (text: string) => {
  for (const s of [RPC_KEY, DB_PASSWORD, SIGNER]) expect(text).not.toContain(s);
};

async function expectRefusal(
  file: string,
  args: readonly string[],
  env: Record<string, string>,
  says: string,
): Promise<void> {
  const p = start(file, args, env);
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  const text = (out + err).trim();
  expectNoSecret(text);
  expect(text).toContain(says);
  expect(text.split("\n")).toHaveLength(1);
  expect(code).toBe(1);
}

describe("a failed start prints no RPC key, database password or signer key", () => {
  test.each([
    ["the keeper", "apps/keeper/src/main.ts", [], "keeper failed to start"],
    ["the indexer", "apps/indexer/src/main.ts", [], "indexer failed to start"],
    ["the indexer's reset", "apps/indexer/src/main.ts", ["--reset"], "indexer failed to start"],
    ["the API", "apps/api/src/main.ts", [], "api failed to start"],
    ["the relay switch", "apps/api/src/relay-flag.ts", ["pause"], "relay:pause failed"],
    ["db:migrate", "packages/db/scripts/migrate.ts", [], "migrate: "],
    ["the chain probe", "packages/core/scripts/chain-probe.ts", [], "chain probe failed"],
    ["the feed check", "packages/core/scripts/feed-check.ts", [], "feed-check failed"],
  ] as const)(
    "%s",
    async (_, file, args, says) => {
      await Promise.all(
        [CLOSED, MALFORMED].map((urls) => expectRefusal(file, args, envOf(urls), says)),
      );
    },
    120_000,
  );

  // It tries a network error again for four minutes; an answer of 400 ends it at once, and viem's error for that
  // holds the URL too.
  test("the token scan", async () => {
    const refusing = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("no", { status: 400 }),
    });
    try {
      const rpc = `http://127.0.0.1:${refusing.port}/v2/${RPC_KEY}`;
      const env = envOf({ ...CLOSED, rpc });
      await expectRefusal("packages/core/scripts/scan-tokens.ts", ["--check"], env, "scan failed");
    } finally {
      refusing.stop(true);
    }
  }, 120_000);

  test.each(["apps/mcp/src/stdio.ts", "apps/mcp/src/main-http.ts"])(
    "%s, with a URL that does not parse",
    async (file) => {
      await expectRefusal(
        file,
        [],
        envOf(MALFORMED),
        "CLOSARI_RPC_URL must be an http or https URL",
      );
    },
    120_000,
  );
});

describe("the MCP server starts without its RPC: the read that fails prints no key either", () => {
  const rpc = (body: object) => JSON.stringify({ jsonrpc: "2.0", ...body });
  const call = rpc({
    id: 1,
    method: "tools/call",
    params: { name: "closari_recovery_info", arguments: {} },
  });
  const expectFailedRead = (answer: string, log: string) => {
    expect(answer).toContain("CHAIN_UNAVAILABLE");
    expect(log).toContain("chain read failed");
    expectNoSecret(answer + log);
  };

  test("over stdio", async () => {
    const p = start("apps/mcp/src/stdio.ts", [], envOf(CLOSED));
    try {
      const params = {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      };
      const lines = [
        rpc({ id: 0, method: "initialize", params }),
        rpc({ method: "notifications/initialized" }),
        call,
      ];
      p.stdin.write(`${lines.join("\n")}\n`);
      p.stdin.flush();
      let answer = "";
      const text = new TextDecoder();
      for await (const chunk of p.stdout) {
        answer += text.decode(chunk, { stream: true });
        if (/"id":1\b.*\n/.test(answer)) break;
      }
      p.kill();
      expectFailedRead(answer, await new Response(p.stderr).text());
    } finally {
      p.kill();
    }
  }, 120_000);

  test("over HTTP", async () => {
    const free = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    const port = free.port;
    await free.stop(true);
    const p = start("apps/mcp/src/main-http.ts", [], { ...envOf(CLOSED), MCP_PORT: `${port}` });
    try {
      const url = `http://127.0.0.1:${port}`;
      const up = async () => (await fetch(`${url}/healthz`).catch(() => null))?.ok === true;
      while (p.exitCode === null && !(await up())) await Bun.sleep(100);
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: call,
      });
      const answer = await res.text();
      p.kill();
      expectFailedRead(answer, await new Response(p.stderr).text());
    } finally {
      p.kill();
    }
  }, 120_000);
});
