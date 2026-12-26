import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ForgeResults, forkProblems, MAY_SKIP, parseResults } from "./run-fork.ts";

const ROOT = join(import.meta.dir, "../..");
const run = (path: string, name: string, status: string, reason?: string) =>
  ({ [`test/fork/${path}:T`]: { test_results: { [name]: { status, reason } } } }) as ForgeResults;

describe("a fork suite that checked nothing is a failure", () => {
  test("a run in which everything passed has no problem", () => {
    expect(forkProblems(run("MarketFork.t.sol", "test_buy()", "Success"), [])).toEqual([]);
  });

  test("a skip that nobody named, whatever it says", () => {
    for (const reason of ["RPC_8453 is not set", undefined])
      expect(
        forkProblems(run("MarketFork.t.sol", "test_buy()", "Skipped", reason), [])[0],
      ).toContain("MarketFork.t.sol test_buy() was SKIPPED and has checked nothing");
  });

  test("a named one passes for its own reason and for no other", () => {
    const of = (reason: string) =>
      forkProblems(run("PostDeploy.t.sol", "test_links()", "Skipped", reason), []);
    expect(of("deployments/8453.json is absent: nothing is deployed yet")).toEqual([]);
    expect(of("launch/input.json is absent: run `bun run launch:input`")).toEqual([]);
    expect(of("RPC_8453 is not set")).toHaveLength(1);
    const replay = (reason: string) =>
      forkProblems(
        run("ReplayFork.t.sol", "test_replay_writesEveryTokenDay()", "Skipped", reason),
        [],
      );
    expect(replay("no archive RPC: bun run replay fork <id>")).toEqual([]);
    expect(replay("something else")).toHaveLength(1);
  });

  test("a failure, and a suite that did not run at all", () => {
    const failed = run("MarketFork.t.sol", "setUp()", "Failure", "backend: 429");
    expect(forkProblems(failed, ["MarketFork.t.sol", "OracleFork.t.sol"])).toEqual([
      "MarketFork.t.sol setUp() FAILED: backend: 429",
      "OracleFork.t.sol was not run",
    ]);
  });

  test("the named tests are those of the two suites that need a deployment, and the replay's", () => {
    const names = (file: string) => {
      const source = readFileSync(join(ROOT, "contracts/test/fork", file), "utf8");
      return [...source.matchAll(/function (test_\w+)\(\)/g)].map((m) => `${m[1]}()`).sort();
    };
    for (const file of ["PostDeploy.t.sol", "PostConfig.t.sol", "ReplayFork.t.sol"])
      expect(
        MAY_SKIP.filter((t) => t.suite === file)
          .map((t) => t.name)
          .sort(),
      ).toEqual(names(file));
  });
});

test("forge's results are found between its notes; without them the run is no run", () => {
  expect(parseResults('Warning: x\n{"a:B":{"test_results":{}}}\n')).toEqual({
    "a:B": { test_results: {} },
  });
  expect(() => parseResults("Error: Compiler run failed")).toThrow("no results");
});

test("without a node, or with one of another chain, the run ends with 1 and prints no URL", async () => {
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x1237" }),
  });
  try {
    const start = async (rpc: string) => {
      const p = Bun.spawn([process.execPath, "run", join(import.meta.dir, "run-fork.ts")], {
        cwd: ROOT,
        env: { ...process.env, RPC_8453: rpc },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const [out, err, code] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      expect(code).toBe(1);
      return out + err;
    };
    expect(await start("")).toContain("RPC_8453 is not set");
    const text = await start(`http://127.0.0.1:${other.port}/v2/k3yS3cr3tValue`);
    expect(text).toContain("a node of chain 4663, not of Base (8453)");
    expect(text).not.toContain("k3yS3cr3tValue");
  } finally {
    other.stop(true);
  }
}, 60_000);

describe("the workflows", () => {
  const text = (name: string) =>
    readFileSync(join(ROOT, ".github/workflows", name), "utf8").replaceAll("\r\n", "\n");

  test("ask Base and nothing else: no node, secret or block of the old chain", () => {
    for (const name of ["ci.yml", "nightly.yml", "release.yml"]) {
      expect([name, /4663|robinhood/i.test(text(name))]).toEqual([name, false]);
      // A variable of that name may still hold a block of the old chain.
      expect([name, /FORK_BLOCK(?!_8453)/.test(text(name))]).toEqual([name, false]);
    }
  });

  test("run the fork suites through this script", () => {
    expect(text("ci.yml")).toContain("- run: bun run contracts:test:fork\n");
    const { scripts } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(scripts["contracts:test:fork"]).toBe("bun run scripts/checks/run-fork.ts");
  });
});
