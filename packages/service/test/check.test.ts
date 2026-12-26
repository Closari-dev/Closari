import { afterEach, describe, expect, test } from "bun:test";
import { createPublicClient, HttpRequestError } from "viem";
import {
  CheckFailure,
  checkChain,
  checkWallet,
  checkWebhooks,
  isUnknownHere,
  rpcHttp,
  runCheck,
  type SelfCheck,
  ServiceConfigError,
  servesReceipts,
  wantedChain,
} from "../src/index.ts";
import { contractAt, type FakeRpc, fakeRpc } from "../src/testing.ts";

const open: FakeRpc[] = [];
const rpc = (o?: Parameters<typeof fakeRpc>[0]) => {
  const r = fakeRpc(o);
  open.push(r);
  return r;
};
afterEach(() => {
  for (const r of open.splice(0)) r.stop();
});
async function run(fn: (check: SelfCheck) => Promise<unknown>, timeoutMs?: number) {
  const lines: string[] = [];
  const code = await runCheck("test", async (c) => void (await fn(c)), {
    write: (l) => lines.push(l),
    timeoutMs,
  });
  return { code, lines, missing: lines.filter((l) => l.startsWith("  MISSING")) };
}
const FACTORY = contractAt(0xf0);

describe("the parts of a check", () => {
  test("all of them run, each on its line; one that fails makes the exit code 1", async () => {
    const r = await run(async (c) => {
      expect(
        await c.part("one", (note) => {
          note("7 rows");
          return { a: 1 };
        }),
      ).toEqual({ a: 1 });
      expect(
        await c.part("two", () => {
          throw new CheckFailure("it is not there");
        }),
      ).toBeUndefined();
      await c.part("three", () => true);
    });
    expect(r.lines).toEqual([
      "  ok       one (7 rows)",
      "  MISSING  two: it is not there",
      "  ok       three",
      "test check: 1 of these do not hold",
    ]);
    expect(r.code).toBe(1);
    expect(await run((c) => c.part("one", () => true))).toMatchObject({
      code: 0,
      lines: ["  ok       one", "test check passed"],
    });
  });

  test("a foreign error's text is not shown; a setting's problem is, by its name", async () => {
    const r = await run(async (c) => {
      await c.part("a", () => {
        throw new Error("secret-in-a-message");
      });
      await c.part("b", () => {
        throw new ServiceConfigError("api", ["RPC_URL is required"]);
      });
    });
    expect(r.lines.join("\n")).not.toContain("secret-in-a-message");
    expect(r.lines[1]).toContain("RPC_URL is required");
  });

  test("a check that hangs, or breaks outside of its parts, fails", async () => {
    const hung = await run(() => new Promise(() => {}), 50);
    expect([hung.code, hung.missing]).toEqual([
      1,
      ["  MISSING  the check itself: it did not end within 0.05 s"],
    ]);
    const broke = await run(async () => {
      throw new TypeError("x");
    });
    expect([broke.code, broke.missing]).toEqual([1, ["  MISSING  the check itself: TypeError"]]);
  });

  test("the chain id after --check", () => {
    expect(wantedChain(["bun", "main.ts", "--check"])).toBeUndefined();
    expect(wantedChain(["bun", "main.ts", "--check", "8453"])).toBe(8453);
    for (const bad of ["mainnet", "0", "-1", "0x2105", "8453;", ""])
      expect(() => wantedChain(["--check", bad])).toThrow("must be a chain id");
  });
});

describe("checkChain", () => {
  const setup = () => ({ a: rpc(), b: rpc({ hostname: "localhost" }) });
  const chain = (
    a: FakeRpc,
    b: FakeRpc | undefined,
    o: Partial<Parameters<typeof checkChain>[1]> = {},
  ) =>
    run((c) =>
      checkChain(c, {
        rpcUrl: a.url,
        rpcUrl2: b?.url,
        needsSecond: true,
        factory: FACTORY,
        startBlock: 900n,
        wanted: 8453,
        ...o,
      }),
    );

  test("passes on two fresh RPCs, says what it saw, and sends nothing", async () => {
    const { a, b } = setup();
    const r = await chain(a, b);
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatch(/ok +RPC_URL \(chain 8453, newest block 1000, [0-3] s old\)/);
    for (const x of [a, b])
      expect(
        [...x.asked].filter((m) => !/^eth_(chainId|get\w+|call|blockNumber)$/.test(m)),
      ).toEqual([]);
  });

  const cases: [string, (a: FakeRpc, b: FakeRpc) => void, string][] = [
    ["another chain", (a) => (a.chainId = 46630), "RPC_URL: it serves chain 46630, not 8453"],
    ["an old head", (_a, b) => (b.age = 121), "RPC_URL_SECONDARY: its newest block is 12"],
    ["no factory", (a) => (a.deployed = false), "RPC_URL: there is no contract at FACTORY_ADDRESS"],
    [
      "a node behind the start",
      (_a, b) => (b.head = 899n),
      "START_BLOCK is after its newest block",
    ],
    ["a broken node", (_a, b) => (b.broken = true), "RPC_URL_SECONDARY: "],
  ];
  test.each(cases)("%s is named with its RPC", async (_, breakIt, says) => {
    const { a, b } = setup();
    breakIt(a, b);
    const r = await chain(a, b);
    expect(r.code).toBe(1);
    expect(r.missing).toHaveLength(1);
    expect(r.missing[0]).toContain(says);
  });

  test("120 seconds are fresh; anvil's clock is not looked at", async () => {
    const { a, b } = setup();
    a.age = b.age = 119;
    expect((await chain(a, b)).code).toBe(0);
    a.age = b.age = 90_000;
    a.chainId = b.chainId = 31337;
    expect((await chain(a, b, { wanted: undefined })).code).toBe(0);
  });

  test("the live chain needs a second RPC, on another host", async () => {
    const { a } = setup();
    expect((await chain(a, undefined)).missing).toEqual([
      "  MISSING  RPC_URL_SECONDARY: it is not set, and chain 8453 needs one",
    ]);
    expect((await chain(a, undefined, { needsSecond: false })).code).toBe(0);
    expect((await chain(a, rpc())).missing).toEqual([
      "  MISSING  two different RPCs for one chain: they have the same host, so they fail together",
    ]);
  });

  test("two RPCs of different chains, when no chain was named", async () => {
    const { a, b } = setup();
    b.chainId = 1;
    expect((await chain(a, b, { wanted: undefined })).missing[0]).toContain(
      "they serve chains 8453 and 1",
    );
  });
});

describe("the webhooks and the wallet", () => {
  const URL_ = "https://hooks.check.invalid/services/T0k3nT0k3n";
  const hooks = (h: Parameters<typeof checkWebhooks>[1], chainId = 8453) =>
    run((c) => checkWebhooks(c, h, chainId));

  test("both severities need an https URL on the live chain, and no URL is shown", async () => {
    expect((await hooks({ critical: URL_, warn: URL_ })).code).toBe(0);
    for (const [h, says] of [
      [{ critical: URL_ }, "ALERT_WEBHOOK_URL_WARN is not set"],
      [{ warn: URL_ }, "ALERT_WEBHOOK_URL_CRITICAL is not set"],
      [{ critical: URL_, warn: "hooks T0k3nT0k3n" }, "ALERT_WEBHOOK_URL_WARN is not a URL"],
      [{ critical: URL_.replace("https", "http"), warn: URL_ }, "must be https"],
      [{ critical: URL_.replace("https", "file"), warn: URL_ }, "CRITICAL is not a URL"],
    ] as const) {
      const r = await hooks(h);
      expect(r.missing[0]).toContain(says);
      expect(r.lines.join()).not.toMatch(/T0k3n|check\.invalid/);
    }
  });

  test("elsewhere a missing one is said, not refused", async () => {
    expect((await hooks({}, 31337)).lines[0]).toContain("(none for critical, none for warn)");
  });

  test("a wallet below what it needs", async () => {
    const a = rpc();
    const wallet = (least: bigint, better?: bigint) =>
      run(async (c) => {
        const chain = await checkChain(c, { rpcUrl: a.url, needsSecond: false, factory: FACTORY });
        if (chain)
          await checkWallet(c, {
            what: "gas money of",
            client: chain.client,
            address: contractAt(0xaa),
            least,
            better,
          });
      });
    expect((await wallet(10n ** 18n)).lines.at(-2)).toContain("(1.0000 ETH)");
    expect((await wallet(1n, 2n * 10n ** 18n)).lines.at(-2)).toContain(
      "(1.0000 ETH, better 2.0000 ETH)",
    );
    expect((await wallet(10n ** 18n + 1n)).missing[0]).toContain("it holds 1.0000 ETH and needs");
  });
});

test("a node that echoes its URL shows no part of it", async () => {
  const a = rpc({ path: "/v2/An0therS3cretKey" });
  a.broken = true;
  const r = await run((c) =>
    checkChain(c, { rpcUrl: a.url, needsSecond: false, factory: FACTORY }),
  );
  expect(r.code).toBe(1);
  expect(r.lines.join()).not.toContain("An0ther");
});

test("a node that asks for a token, instead of saying that it does not know a transaction, serves no receipts", async () => {
  const x = rpc();
  expect(await servesReceipts(x.url)).toBe(true);
  x.receipts = false;
  expect(await servesReceipts(x.url)).toBe(false);
  // One that does not answer has not said so.
  x.broken = true;
  await expect(servesReceipts(x.url)).rejects.toThrow();
});

test("an HTTP 403 with an answer in it is an answer; one without is not", async () => {
  let body: unknown = [
    {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Archive requests require a personal token." },
    },
  ];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const [{ id }] = (await req.json()) as [{ id: number }];
      return Response.json(Array.isArray(body) ? body.map((b) => ({ ...b, id })) : body, {
        status: 403,
      });
    },
  });
  try {
    const client = createPublicClient({
      transport: rpcHttp(`http://127.0.0.1:${server.port}`, { batchSize: 10, retryCount: 0 }),
    });
    const ask = () =>
      client.getTransactionReceipt({ hash: `0x${"ab".repeat(32)}` }).catch((e) => e);
    const told = await ask();
    expect(isUnknownHere(told)).toBe(true);
    expect(told.walk((e: unknown) => e instanceof HttpRequestError)).toBeNull();
    body = { message: "Forbidden" };
    expect((await ask()).walk((e: unknown) => e instanceof HttpRequestError)).not.toBeNull();
  } finally {
    server.stop(true);
  }
});
