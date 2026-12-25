// Nothing may go to the old chain. Every command reads the manifest first and then asks the RPC for its chain; both refuse.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { checkChain, dataFee, oldManifestProblem } from "./chain.ts";
import { deploy } from "./deploy.ts";
import { loadManifest, parseManifest } from "./manifest.ts";
import { openDeployment } from "./open.ts";
import { askSafe } from "./safe-tx.ts";
import { makeViews } from "./stock-views.ts";
import { completeJson, type RawManifest, synthetic } from "./testing.ts";
import { makeTry } from "./try-safe.ts";

const folder = mkdtempSync(join(tmpdir(), "closari-chain-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const file = (change: (raw: RawManifest) => void = () => {}) => {
  const raw = completeJson();
  change(raw);
  const path = join(folder, "manifest.json");
  writeFileSync(path, JSON.stringify(raw));
  return path;
};
const OLD = /Robinhood Chain \(4663\).*Closari's mainnet is Base \(8453\)/;

/** An RPC of a chain that counts what it is asked beside its chain. */
function rpcOf(chainId: number) {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const parsed = await request.json();
      const answer = ({ id, method }: { id: number; method: string }) => {
        seen.push(method);
        const result = method === "eth_chainId" ? `0x${chainId.toString(16)}` : null;
        return { jsonrpc: "2.0", id, result };
      };
      return Response.json(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed));
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

describe("a manifest for the old chain", () => {
  test("is refused outright, before any other fault, and Base is named", () => {
    const old = (raw: RawManifest) => {
      raw.chain.id = 4663;
      delete raw.timelock;
    };
    expect(() => loadManifest(file(old))).toThrow(OLD);
    expect(() => loadManifest(file((raw) => (raw.chain.id = "4663")))).toThrow(OLD);
    const raw = completeJson();
    raw.chain.id = 4663;
    expect(() => parseManifest(raw)).toThrow(OLD);
    expect(() => parseManifest(raw)).not.toThrow(/faults/);
  });

  test("so is one that only takes the old chain's RPC", () => {
    for (const key of ["rpcEnv", "rpcSecondaryEnv"])
      expect(() => loadManifest(file((raw) => (raw.chain[key] = "RPC_4663")))).toThrow(
        /takes an RPC of Robinhood Chain \(4663\), from RPC_4663.*Base \(8453\)/,
      );
    expect(oldManifestProblem(completeJson())).toBeNull();
    for (const nothing of [null, 1, "x", {}, { chain: null }])
      expect(oldManifestProblem(nothing)).toBeNull();
  });

  test("the committed prediction is of Base, or there is none", () => {
    const names = readdirSync(join(import.meta.dir, "../../contracts/deployments"));
    expect(names.filter((name) => /^4663(-proposals|\.predicted)?\.json$/.test(name))).toEqual([]);
  });
});

describe("an RPC of another chain than the manifest's", () => {
  const io = { print: () => {}, ask: () => "yes" };
  const flags = { staking: false, broadcast: true, goesOn: false, signer: ["--ledger"] };
  const commands: [string, (path: string, url: string) => Promise<unknown>][] = [
    ["launch:deploy", (path) => deploy({ ...flags, manifest: path }, io, {} as never)],
    [
      "launch:deploy --staking",
      (path) => {
        const manifest = file((raw) => {
          raw.clsr.token = synthetic(0x71);
          raw.clsr.holder = synthetic(0x72);
          raw.staking.tiers = ["1", "2", "3"].map((t) => `${t}${"0".repeat(21)}`);
        });
        expect(manifest).toBe(path);
        return deploy({ ...flags, staking: true, manifest }, io, {} as never);
      },
    ],
    ["launch:views", (path) => makeViews({ ...flags, manifest: path }, io)],
    ["everything after the deploy", (path) => openDeployment(path)],
    [
      "launch:batch --try",
      (_, url) => makeTry(synthetic(0x5a) as Hex, () => {}, { RPC_8453: url }),
    ],
    ["launch:read", (_, url) => askSafe(url, synthetic(0x5a) as Hex)],
  ];
  for (const [name, run] of commands)
    test(`${name} asks nothing but the chain's id, and stops`, async () => {
      for (const [chainId, reason] of [
        [4663, OLD],
        [1, "the RPC is of chain 1, not 8453"],
      ] as const) {
        const rpc = rpcOf(chainId);
        process.env.RPC_8453 = rpc.url;
        const path = file();
        try {
          await expect(run(path, rpc.url)).rejects.toThrow(reason);
        } finally {
          delete process.env.RPC_8453;
          rpc.stop();
        }
        expect([...new Set(rpc.seen)]).toEqual(["eth_chainId"]);
      }
    });

  test("the old chain's variable is not looked at", async () => {
    process.env.RPC_4663 = "http://127.0.0.1:1";
    try {
      await expect(openDeployment(file())).rejects.toThrow("RPC_8453 is not set");
    } finally {
      delete process.env.RPC_4663;
    }
  });

  test("Base is taken", async () => {
    await checkChain({ getChainId: async () => 8453 });
  });
});

test("posting the data costs what the chain's own contract says, for each transaction", async () => {
  const sizes: bigint[] = [];
  const client = (code: Hex | undefined) =>
    ({
      getCode: async () => code,
      readContract: async ({ args: [size] }: { args: [bigint] }) => {
        sizes.push(size);
        return 7n;
      },
    }) as never;
  expect(await dataFee(client("0x60"), ["0x", "0x123456"])).toBe(14n);
  expect(sizes).toEqual([100n, 103n]);
  expect(await dataFee(client(undefined), ["0x"])).toBe(0n);
});

test("no tool names the old chain any more, but the one that refuses it", () => {
  const tools = readdirSync(import.meta.dir).filter(
    (f) => f.endsWith(".ts") && !f.includes(".test."),
  );
  const naming = tools.filter((f) =>
    /4663|Robinhood/.test(readFileSync(join(import.meta.dir, f), "utf8")),
  );
  expect(naming).toEqual(["chain.ts"]);
});
