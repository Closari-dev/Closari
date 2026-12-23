// The rehearsal of the launch (scripts/launch/dry-run.ts) against a stand-in for the live chain: a node with the contracts of
// chain 4663 that the launch needs. Before the launch it runs against the chain itself. Needs `forge build`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { type DryRun, dryRun, nextLaunchDay } from "../../launch/dry-run.ts";
import type { CompleteManifest } from "../../launch/input.ts";
import { CONTRACTS_DIR } from "../../launch/predict.ts";
import { completeJson, movedTo, syntheticManifest } from "../../launch/testing.ts";
import { built, type Local, startLocal4663 } from "./chain.ts";

const MINUTES = 60_000;
const PRICE = 18_812_000_000n;
const manifest = syntheticManifest() as CompleteManifest;
let upstream: Local;
beforeAll(async () => {
  upstream = await startLocal4663(18_618);
  await upstream.installSafes();
  await upstream.prepare(manifest, PRICE);
}, 2 * MINUTES);
afterAll(() => upstream?.stop());

async function rehearse(more: Partial<DryRun> = {}) {
  const lines: string[] = [];
  const failed = await dryRun({
    upstream: upstream.rpc,
    print: (line) => lines.push(line),
    writeRound: async (node, feed, at) => {
      await node.send(feed as Address, built("MockProxy").abi, "push", [PRICE, at]);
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
    const { lines, failed, log } = await rehearse();
    if (failed) console.log(lines.join("\n"));
    expect(failed).toBeNull();
    expect(lines.filter((l) => l.startsWith("ok"))).toHaveLength(21);
    expect(lines).toContain("the whole launch went through on a copy of the live chain");
    for (const words of [
      "$ bun run launch:deploy --broadcast --unlocked --continue",
      "$ bun run launch:batch --setup",
      "Sun 10:00 ET, Sun 15:00 UTC",
      "Mon 16:05 ET, Mon 21:05 UTC",
      "THIS IS A REHEARSAL'S FILE. NEVER SIGN IT.",
    ])
      expect(log).toContain(words);
    // Every command says at its end whether all is well.
    expect(log).toContain("5 checks of the chain passed");
    expect(log).toContain("not checked: staking is not live yet");
    expect(log).not.toContain("[PASS]");
    // The copied chain has seen no transaction.
    expect(await upstream.client.getBlockNumber({ cacheTime: 0 })).toBe(before);
  },
  20 * MINUTES,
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
    const raw = movedTo(completeJson(), nextLaunchDay(now).iso);
    // Made before, by another version than the practice Safes of the rehearsal.
    for (const role of ["owner", "guardian", "treasury"])
      raw.multisigs[role].address = await upstream.makeSafe(raw.multisigs[role], {
        version: "1.4.1",
      });
    const folder = mkdtempSync(join(tmpdir(), "closari-real-"));
    const path = join(folder, "manifest.json");
    writeFileSync(path, JSON.stringify(raw));
    const { lines, failed, log } = await rehearse({ manifest: path, stopAfter: 5 });
    if (failed) console.log(lines.join("\n"));
    expect(failed).toBeNull();
    expect(lines.filter((l) => l.startsWith("ok"))).toHaveLength(20);
    expect(log).toContain(`owner          ${raw.multisigs.owner.address}`);
    expect(log).toContain(`launch:manifest --check ${path}`);
    // Their manifest is not touched, and the real Safes have sent nothing.
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(raw));
    rmSync(folder, { recursive: true, force: true });
  },
  20 * MINUTES,
);
