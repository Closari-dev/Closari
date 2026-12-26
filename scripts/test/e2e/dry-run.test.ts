// The rehearsal of the launch (scripts/launch/dry-run.ts) against a stand-in for the live chain: a node with the contracts of
// chain 8453 that the launch needs. Before the launch it runs against the chain itself. Needs `forge build`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { type DryRun, dryRun, listingOf, moved, nextLaunchDay } from "../../launch/dry-run.ts";
import { buildFolder } from "../../launch/forge.ts";
import type { CompleteManifest } from "../../launch/input.ts";
import { CONTRACTS_DIR } from "../../launch/predict.ts";
import {
  completeJson,
  larger,
  movedTo,
  stockEntry,
  syntheticManifest,
} from "../../launch/testing.ts";
import { compileProblem, findSolc, type Request, requestsOf } from "../../launch/verify.ts";
import { built, type Local, startLocalBase } from "./chain.ts";

const MINUTES = 60_000;
const PRICE = 18_812_000_000n;
/** NVDAc's on 2026-12-25. */
const MULTIPLIER = 1_001_250_567_336_180_055n;
const manifest = syntheticManifest() as CompleteManifest;
const LAUNCH = Object.keys(manifest.assets);
let upstream: Local;
/** The next launch day whose eve is a trading day, or is none: they are listed at other hours. */
async function launchDay(eveTrades: boolean): Promise<string> {
  let from = Number((await upstream.client.getBlock()).timestamp);
  for (;;) {
    const day = nextLaunchDay(from);
    if (listingOf(day).afterBell === eveTrades) return day.iso;
    from = day.openTs;
  }
}
beforeAll(async () => {
  upstream = await startLocalBase(18_618);
  await upstream.installSafes();
  // PLTR's feed is on the real chain already, long before the stock joins.
  const known = { ...manifest.assets, PLTR: stockEntry("PLTR") };
  await upstream.prepare({ ...manifest, assets: known } as CompleteManifest, PRICE);
}, 2 * MINUTES);
afterAll(() => upstream?.stop());

async function rehearse(more: Partial<DryRun> = {}) {
  const lines: string[] = [];
  const failed = await dryRun({
    upstream: upstream.rpc,
    // The stand-in has no software of Base: what the real tokens would say is written here.
    real: {
      outside: async () => [{ item: "USDC", problem: null }],
      stocks: async (_, m) =>
        Object.entries(m.assets).map(([ticker, { token }]) => ({
          ...{ token, symbol: `${ticker}c`, uiMultiplier: MULTIPLIER },
          ...{ newUIMultiplier: MULTIPLIER, effectiveAt: 0n },
        })),
    },
    print: (line) => lines.push(line),
    writeRound: async (node, feed, at, bps) => {
      await node.send(feed as Address, built("MockProxy").abi, "push", [moved(PRICE, bps), at]);
    },
    ...more,
  }).then(
    () => null,
    (e: Error) => e.message,
  );
  const log = readFileSync(join(CONTRACTS_DIR, "launch-rehearsal/rehearsal.log"), "utf8");
  return { lines, failed, log };
}

test(
  "the whole launch goes through, and the log has what a person sees",
  async () => {
    const before = await upstream.client.getBlockNumber({ cacheTime: 0 });
    const { lines, failed, log } = await rehearse({ day: await launchDay(false) });
    if (failed) console.log(lines.join("\n"), failed);
    expect(failed).toBeNull();
    // PLTR's joining is the last one.
    expect(lines.filter((l) => l.startsWith("ok"))).toHaveLength(33);
    expect(lines).toContain("the whole launch went through on a copy of the live chain");
    // It says what was not real, and what the accounts spend.
    const said = lines.join("\n");
    expect(said).toContain(
      `MOCKED, not real: the stock tokens ${[...LAUNCH, "PLTR"].map((t) => `${t}c`).join(", ")} and the factory`,
    );
    // Twelve of the deploy, and a view for each stock of the launch.
    expect(said).toMatch(
      new RegExp(` {2}deployer {2}${12 + LAUNCH.length} transactions, \\d+ gas, `),
    );
    expect(said).toMatch(/ {2}relayer {3}1 transactions, \d+ gas, /);
    expect(said).toMatch(/ {2}keeper {4}\d+ transactions, \d+ gas, /);
    // The launch's own plan: six markets of 2 USDC, a pool of 100, and the mark of 72.
    for (const words of [
      "A day has 6 markets and can cost the pool 12 USDC at most",
      "if all 6 traded markets go against it",
      "the pool holds 100 USDC, and 72 USDC are enough",
      "with which it goes on after a day that costs all it can",
      "$ bun run launch:deploy --broadcast --unlocked --continue",
      "$ bun run launch:batch --setup",
      "the feeds still stand",
      " 10:00 ET, ",
      " 16:05 ET, ",
      "THIS IS A REHEARSAL'S FILE. NEVER SIGN IT.",
    ])
      expect(log).toContain(words);
    // Every command says at its end whether all is well.
    expect(log).toContain("5 checks of the chain passed");
    expect(log).toContain("$ bun run launch:batch --deposit-cap 10000 --with-final-delay");
    expect(log).toContain("not checked: staking is not live yet");
    expect(log).not.toContain("[PASS]");
    // The copied chain has seen no transaction.
    expect(await upstream.client.getBlockNumber({ cacheTime: 0 })).toBe(before);
  },
  20 * MINUTES,
);

test(
  "a launch with two stocks after a trading day goes through as well, and another one joins later",
  async () => {
    const { lines, failed, log } = await rehearse({
      ...{ stocks: ["NVDA", "TSLA"], day: await launchDay(true) },
    });
    if (failed) console.log(lines.join("\n"), failed);
    expect(failed).toBeNull();
    // One stage less: with two markets the guardian voids none.
    expect(lines.filter((l) => l.startsWith("ok"))).toHaveLength(32);
    expect(lines.join("\n")).toContain(
      "Later: PLTR joins, with its view and one batch of the owner",
    );
    for (const words of [
      "the bell of the eve has not rung",
      "A day has 2 markets and can cost the pool 4 USDC at most",
      "the pool holds 100 USDC, and 44 USDC are enough",
      "if all 2 traded markets go against it",
      "make the views of NVDA, TSLA on 8453",
    ])
      expect(log).toContain(words);
  },
  20 * MINUTES,
);

test(
  "a request that differs in a source, a setting, a library or an argument is not the deployed code",
  () => {
    // The build that the rehearsal before has left.
    const requests = requestsOf(manifest, null, buildFolder("local", "plain"));
    const of = (name: string) => structuredClone(requests.find((r) => r.name === name) as Request);
    const solc = findSolc(of("HousePool").compilerVersion);
    const says = (name: string, change: (request: Request) => void) => {
      const request = of(name);
      change(request);
      return compileProblem(request, solc);
    };
    const other = "it compiles to other code than the deploy sends";
    const source = (r: Request) => r.input.sources[r.identifier.split(":")[0] as string];
    expect(says("HousePool", () => {})).toBeNull();
    expect(
      says("HousePool", (r) => {
        const file = source(r) as { content: string };
        file.content = file.content.replace("MAX_BUDGET_BPS_CAP = 500", "MAX_BUDGET_BPS_CAP = 501");
      }),
    ).toBe(other);
    expect(
      says("HousePool", (r) => {
        r.input.settings.optimizer.runs = 200;
      }),
    ).toBe(other);
    expect(
      says("MarketFactory", (r) => {
        r.input.settings.libraries = { "src/lib/PriorMath.sol": { PriorMath: r.at } };
      }),
    ).toBe(other);
    expect(
      says("HousePool", (r) => {
        r.args = r.args.replace(/.$/, "0");
      }),
    ).toBe(other);
    expect(
      says("HousePool", (r) => {
        r.input.sources = {};
      }),
    ).toContain("does not compile");
    // Nothing of this computer, and nothing outside the project, is in what would be published.
    const names = requests.flatMap((r) => Object.keys(r.input.sources));
    expect(names.filter((name) => !/^(src|lib)\//.test(name) || name.includes(".."))).toEqual([]);
  },
  2 * MINUTES,
);

test(
  "a step that fails stops it, with its name and the reason",
  async () => {
    const feed = manifest.assets.TSLA?.clFeed as Address;
    const code = (await upstream.client.getCode({ address: feed })) as Hex;
    await upstream.test.setCode({ address: feed, bytecode: "0x" });
    const { lines, failed, log } = await rehearse();
    await upstream.test.setCode({ address: feed, bytecode: code });
    expect(failed).toContain("BadFeed");
    expect(lines).toContain("FAIL Step 1: the deploy is simulated");
    expect(log).toContain("BadFeed");
  },
  5 * MINUTES,
);

// Last: it puts Safes on the stand-in, at the addresses that the other cases use on their copies.
test(
  "with a manifest it takes the accounts and the multisigs that are on the chain already",
  async () => {
    const now = Number((await upstream.client.getBlock()).timestamp);
    // The larger plan: nine markets of 140 USDC, and larger budgets later.
    const raw = movedTo(larger(completeJson()), nextLaunchDay(now).iso);
    // Made before, by another version than the practice Safes of the rehearsal.
    for (const role of ["owner", "guardian", "treasury"])
      raw.multisigs[role].address = await upstream.makeSafe(raw.multisigs[role], {
        version: "1.4.1",
      });
    const folder = mkdtempSync(join(tmpdir(), "closari-real-"));
    const path = join(folder, "manifest.json");
    writeFileSync(path, JSON.stringify(raw));
    const { lines, failed, log } = await rehearse({
      manifest: path,
      stopAfter: 5,
      finalDelay: "later",
    });
    if (failed) console.log(lines.join("\n"), failed);
    expect(failed).toBeNull();
    expect(lines.filter((l) => l.startsWith("ok"))).toHaveLength(31);
    expect(log).toContain(`owner          ${raw.multisigs.owner.address}`);
    expect(log).toContain("if all 9 traded markets go against it");
    expect(log).toContain("$ bun run launch:batch --budgets launch");
    expect(log).toContain("$ bun run launch:batch --final-delay");
    expect(log).not.toContain("--with-final-delay");
    expect(log).toContain(`launch:manifest --check ${path}`);
    // Their manifest is not touched, and the real Safes have sent nothing.
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(raw));
    rmSync(folder, { recursive: true, force: true });
  },
  20 * MINUTES,
);
