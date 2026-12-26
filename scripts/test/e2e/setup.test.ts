// From the deploy to a funded pool and beyond, as the team does it: launch:batch writes a file, every signer reads it with
// launch:read, the owners of a real Safe 1.5.0 approve it, the Safe executes it through the multi-send contract that its app
// uses, and launch:post-config looks at the result. Against a local node with chain id 8453. Needs `forge build`.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calendar,
  housePoolAbi,
  marketFactoryAbi,
  stockTokenAllowListAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  keccak256,
  parseAbi,
  toHex,
} from "viem";
import {
  type BuilderFile,
  callOf,
  HALT_REASON,
  type Kind,
  MODE,
  proposal,
} from "../../launch/batch.ts";
import { TRANSACTION_GAS } from "../../launch/chain.ts";
import { chainFindings } from "../../launch/check.ts";
import { deploy, readDeployment, readRepository } from "../../launch/deploy.ts";
import { FILES, LOCAL_DEPLOYED_PATH, notedPath } from "../../launch/files.ts";
import { committedHashes } from "../../launch/hashes.ts";
import { type CompleteManifest, PINNED, readManifest } from "../../launch/input.ts";
import { makeBatch } from "../../launch/make-batch.ts";
import { byViews, openDeployment } from "../../launch/open.ts";
import { postConfig } from "../../launch/post-config.ts";
import { type Addresses, CONTRACTS_DIR, predict } from "../../launch/predict.ts";
import { readBatchFile } from "../../launch/read.ts";
import { askSafe, hashLines, SAFE_VERSIONS } from "../../launch/safe-tx.ts";
import { makeViews } from "../../launch/stock-views.ts";
import { larger, completeJson as launchJson, type RawManifest } from "../../launch/testing.ts";
import { makeTry, tryCalls } from "../../launch/try-safe.ts";
import type { Transaction } from "../../launch/words.ts";
import { built, type Local, type Multisig, startLocalBase, without } from "./chain.ts";

/** The larger plan: every kind of market, and budgets that rise. The rehearsal (dry-run.test.ts) has the launch's own. */
const completeJson = (): RawManifest => larger(launchJson());
const PORT = 18615;
const MINUTES = 60_000;
// Bun's five seconds are too few for a command on a slow disk, and a test that times out takes the node down for all others.
setDefaultTimeout(2 * MINUTES);
const USDC = PINNED.usdg.address;
/** One test changes the pinned registry; other test files in the same process read it. */
const REGISTRY = { ...PINNED.oracleRegistry };
const HOUR = 3_600;

type Role = keyof CompleteManifest["multisigs"];
let node: Local;
let folder: string;
let path: string;
let m: CompleteManifest;
let coinbase: CompleteManifest["assets"];
let a: Addresses;
const lines: string[] = [];
const print = (line: string) => lines.push(line);
const said = () => lines.join("\n");

const safes: Record<string, Address> = {};
function writeManifest(change: (raw: RawManifest) => void = () => {}) {
  const raw = completeJson();
  for (const [role, address] of Object.entries(safes)) raw.multisigs[role].address = address;
  change(raw);
  writeFileSync(path, JSON.stringify(raw));
}

const make = async (kind: Kind) => {
  lines.length = 0;
  try {
    return await makeBatch(kind, path, print);
  } catch (e) {
    throw new Error(`${(e as Error).message}\n${said()}`);
  }
};
const check = (budgets: "canary" | "launch" = "canary", delay: "launch" | "final" = "launch") => {
  lines.length = 0;
  return postConfig(path, { budgets, delay }, print);
};
const textOf = (file: string) => readFileSync(join(CONTRACTS_DIR, "..", file), "utf8");
const callsOf = (file: string) =>
  (JSON.parse(textOf(file)) as BuilderFile).transactions.map(callOf);
const deployNow = () =>
  deploy(
    { manifest: path, staking: false, broadcast: true, goesOn: false, signer: ["--unlocked"] },
    { print, ask: (q) => q.split("type: ")[1] ?? null },
    { ...readRepository(), codeHashes: committedHashes() },
  );

/** Writes a file and signs it: every signer reads in it what launch:batch has printed, and that it is for their Safe. */
async function sign(kind: Kind) {
  const { batch, files } = await make(kind);
  const text = textOf(files[0] as string);
  const read = readBatchFile(text, readDeployment(LOCAL_DEPLOYED_PATH));
  for (const words of read.words) expect(lines).toContain(words);
  expect(read.safe).toBe(batch.from.address);
  expect(read.role).toBe(batch.from.role);
  expect(lines).toContain(`calls hash      ${read.hash}`);
  expect(read.isRehearsal).toBe(true);
  const role = Object.keys(safes).find((r) => safes[r] === batch.from.address) as Role;
  const calls = callsOf(files[0] as string);
  const receipt = await node.execFile(m.multisigs[role] as Multisig, calls, said());
  return { batch, files, receipt };
}
/** The line that says whether the pool needs money. */
const advice = () =>
  lines.find((l) => /^(nothing to do|look again|Top up|NO DAY|money is|listing is)/.test(l));
/** The command that launch:batch prints for the second step, with an account of the node in place of the hardware wallet. */
function castLine(which = 0): string {
  const line = lines.filter((l) => l.includes("cast send"))[which] ?? "";
  const [, to, file] =
    /cast send (0x\w{40}) "\$\(cat (\S+)\)" --chain 8453 --rpc-url/.exec(line) ?? [];
  const from = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  const args = ["send", to ?? "", textOf(file ?? ""), "--rpc-url", node.rpc, "--unlocked"];
  const p = spawnSync("cast", [...args, "--from", from], { encoding: "utf8" });
  return p.status === 0 ? "sent" : p.stderr;
}
const wait = async (seconds: number) => {
  await node.test.increaseTime({ seconds });
  await node.test.mine({ blocks: 1 });
};
const pool = <N extends "freeCash" | "totalSupply" | "reserved" | "queuedShares">(
  functionName: N,
) => node.client.readContract({ address: a.pool, abi: housePoolAbi, functionName });
const shares = (of: Address) =>
  node.client.readContract({
    ...{ address: a.pool, abi: housePoolAbi, functionName: "balanceOf", args: [of] },
  });
const byHand = (functionName: string, args: readonly unknown[]) =>
  node.execSafe(
    m.multisigs.owner,
    a.timelock,
    encodeFunctionData({ abi: timelock.timelockAbi as Abi, functionName, args }),
  );

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "closari-setup-"));
  path = join(folder, "manifest.json");
  node = await startLocalBase(PORT);
  await node.installSafes();
  const { multisigs } = completeJson();
  for (const role of ["owner", "guardian", "treasury"])
    safes[role] = await node.makeSafe(multisigs[role]);
  writeManifest();
  m = readManifest(path).manifest;
  a = predict(m.deployer, m.clsr.stakingDeployer).addresses;
  await node.prepare(m, 18_812_000_000n);
  process.env[m.chain.rpcEnv] = node.rpc;
  const mint = { abi: built("MockUSDG").abi, args: [safes.treasury, 20_000_000_000n] };
  await node.send(USDC, mint.abi, "mint", mint.args);
  await deployNow();
  const values = Object.entries(m.assets).map(([ticker, { token }]) => ({
    ...{ token, symbol: `${ticker}c`, uiMultiplier: 10n ** 18n },
    ...{ newUIMultiplier: 10n ** 18n, effectiveAt: 0n },
  }));
  await node.mockStocks(values);
  // From here on a stock is what the contracts call it: its view.
  coinbase = m.assets;
  m = byViews(m, readDeployment(LOCAL_DEPLOYED_PATH).views);
}, 5 * MINUTES);
const madeViews = () =>
  makeViews(
    { manifest: path, broadcast: true, signer: ["--unlocked"] },
    { print, ask: (q) => q.split("type: ")[1] ?? null },
  );

afterAll(async () => {
  Object.assign(PINNED.oracleRegistry, REGISTRY);
  await node?.stop();
  rmSync(folder, { recursive: true, force: true });
  for (const file of [LOCAL_DEPLOYED_PATH, notedPath(LOCAL_DEPLOYED_PATH)])
    rmSync(file, { force: true });
});

test(
  "the trial file goes through a throwaway Safe with the same owners, and changes nothing",
  async () => {
    const twin = { owners: m.multisigs.owner.owners, threshold: m.multisigs.owner.threshold };
    const safe = await node.makeSafe(twin);
    const env = { RPC_8453: node.rpc, LAUNCH_MANIFEST: path };
    lines.length = 0;
    const file = await makeTry(safe, print, env);
    expect(said()).toContain("the deploy's check of a multisig's creation accepts this Safe");
    expect(said()).toContain("its owners and threshold are those of the owner multisig");
    for (const words of readBatchFile(textOf(file), null).words) expect(lines).toContain(words);
    const eth = await node.client.getBalance({ address: safe });
    await node.execFile({ ...twin, address: safe }, callsOf(file), said());
    expect(await node.client.getBalance({ address: safe })).toBe(eth);
    await makeTry(await node.makeSafe({ ...twin, threshold: 1 }), print, env);
    expect(said()).toContain("NONE of the manifest's multisigs");
    await expect(makeTry(a.pool, print, env)).rejects.toThrow("no factory of Safe made it");
    // Before the manifest is complete: it compares what is there, and still refuses a real multisig.
    const early = join(folder, "early.json");
    const raw = completeJson();
    raw.multisigs.owner = { address: safes.owner, owners: ["REPLACE"], threshold: 3 };
    raw.multisigs.treasury = { address: "REPLACE", owners: "REPLACE", threshold: "REPLACE" };
    writeFileSync(early, JSON.stringify(raw));
    const unfinished = { ...env, LAUNCH_MANIFEST: early };
    lines.length = 0;
    await makeTry(safe, print, unfinished);
    expect(said()).toContain(
      "does not name the signers of the owner and the treasury multisig yet",
    );
    const { guardian } = m.multisigs;
    await makeTry(await node.makeSafe(guardian), print, unfinished);
    expect(said()).toContain("those of the guardian multisig");
    await expect(makeTry(safes.owner as Address, print, unfinished)).rejects.toThrow("throwaway");
    lines.length = 0;
    await makeTry(safe, print, { RPC_8453: node.rpc });
    expect(said()).toContain("make sure yourself that this is none of the three multisigs");
    rmSync(join(CONTRACTS_DIR, "..", file), { force: true });
  },
  5 * MINUTES,
);

test(
  "a Safe of every version gives the hashes that the signers are told, and runs what the app makes of a file",
  async () => {
    const twin = { owners: m.multisigs.owner.owners, threshold: m.multisigs.owner.threshold };
    for (const version of SAFE_VERSIONS) {
      const address = await node.makeSafe(twin, { version });
      expect(await askSafe(node.rpc, address)).toEqual({ nonce: 0n, version });
      const [toItself, approve] = tryCalls(address) as [Transaction, Transaction];
      for (const [nonce, calls] of [[toItself, approve], [approve]].entries()) {
        const lines = hashLines(address, calls, BigInt(nonce), version);
        // The Safe's own contract works the hash out again, and so does its domain.
        await node.execFile({ ...twin, address }, calls, lines.join("\n"));
        const domain = await node.client.readContract({
          ...{ address, abi: parseAbi(["function domainSeparator() view returns (bytes32)"]) },
          functionName: "domainSeparator",
        });
        expect(lines).toContain(`domain hash     ${domain}`);
      }
      await expect(node.execFile({ ...twin, address }, [approve], "")).rejects.toThrow("told that");
      expect((await askSafe(node.rpc, address)).nonce).toBe(2n);
    }
    await expect(askSafe(node.rpc, a.pool)).rejects.toThrow();
  },
  5 * MINUTES,
);

describe("the setup", () => {
  test(
    "has to come before the money, and the check fails before it",
    async () => {
      await expect(make({ name: "test-deposit" })).rejects.toThrow("the setup comes before this");
      const record = readFileSync(LOCAL_DEPLOYED_PATH, "utf8");
      const { multisigs } = JSON.parse(record) as { multisigs: Record<Role, Address> };
      writeFileSync(LOCAL_DEPLOYED_PATH, record.replaceAll(multisigs.guardian, multisigs.owner));
      await expect(make({ name: "pause" })).rejects.toThrow("launch:read would refuse the file");
      writeFileSync(LOCAL_DEPLOYED_PATH, record);
      expect(await check()).toBe(false);
      expect(said()).toContain("WrongValue");
    },
    5 * MINUTES,
  );

  test(
    "a proposal that is left over stops it until somebody cancels it, and one that fails writes no file",
    async () => {
      // Somebody proposed by hand while there was no delay.
      const call = { abi: marketFactoryAbi, functionName: "setListingBounty", args: [0n] } as const;
      const calls = [{ to: a.factory, data: encodeFunctionData(call) }];
      const { executionData, id } = proposal(calls, "by hand", "0x01");
      await byHand("propose", [MODE, executionData, 0n]);
      await expect(make({ name: "setup" })).rejects.toThrow("cancel it before the setup");
      expect(said()).toContain(`bun run launch:batch --cancel ${id}`);
      await sign({ name: "cancel", id, by: "guardian" });
      await expect(make({ name: "cancel", id, by: "guardian" })).rejects.toThrow("is pending");

      const file = join(CONTRACTS_DIR, FILES.local, "setup.json");
      rmSync(file, { force: true });
      // Nobody may list a day before the money and the checks are through, so the guardian comes first.
      await expect(make({ name: "setup" })).rejects.toThrow("listing is OPEN on the chain");
      expect(await check()).toBe(false);
      expect(said()).toContain("LISTING IS OPEN, AND THAT IS RIGHT ONLY AFTER STEP 7 (--resume)");
      await sign({ name: "guardian-start", days: [] });
      // No stock has its view yet, and then one has the wrong one.
      await expect(make({ name: "setup" })).rejects.toThrow("the view of NVDA is not made yet");
      expect(await madeViews()).toBe(true);
      const recorded = readFileSync(LOCAL_DEPLOYED_PATH, "utf8");
      const { NVDA, TSLA } = m.assets;
      const swapped = recorded.replace(NVDA?.token as string, TSLA?.token as string);
      writeFileSync(LOCAL_DEPLOYED_PATH, swapped);
      await expect(make({ name: "setup" })).rejects.toThrow(
        `the view of NVDA is ${NVDA?.token}, and the record of the deploy has ${TSLA?.token}`,
      );
      writeFileSync(LOCAL_DEPLOYED_PATH, recorded);
      const feed = m.assets.TSLA?.clFeed as Address;
      const code = (await node.client.getCode({ address: feed })) as Hex;
      await node.test.setCode({ address: feed, bytecode: "0x" });
      await expect(make({ name: "setup" })).rejects.toThrow("fails on a copy of the chain");
      expect(existsSync(file)).toBe(false);
      await node.test.setCode({ address: feed, bytecode: code });
    },
    5 * MINUTES,
  );

  test(
    "is one transaction of a Safe 1.5.0, and afterwards everything is as the manifest says",
    async () => {
      const { batch, files, receipt } = await sign({ name: "setup" });
      expect(files).toEqual(["contracts/launch-rehearsal/setup.json"]);
      expect(said()).toContain("REHEARSAL Closari setup");
      expect(said()).toContain("   - The timelock's delay becomes 1 h.");
      console.log(`      the setup used ${receipt.gasUsed} gas`);
      // Half of what one transaction may use on Base.
      expect(receipt.gasUsed).toBeLessThan(TRANSACTION_GAS / 2n);
      // The signers read which of Coinbase's tokens stands behind each stock.
      for (const [ticker, { token }] of Object.entries(m.assets))
        expect(said()).toContain(
          `stock           ${ticker}, Coinbase's token ${coinbase[ticker]?.token}, view ${token}, made by our hub: yes`,
        );
      const state = { address: a.timelock, abi: timelock.timelockAbi } as const;
      const args = [batch.ids[0] as Hex] as const;
      const operation = { ...state, functionName: "operationState", args } as const;
      expect(await node.client.readContract(operation)).toBe(timelock.OPERATION.done);
      expect(await check()).toBe(true);
      expect(said()).toContain("no proposal is pending");
      expect(said()).toContain(
        "proposals       1 executed so far, each from a file of launch:batch",
      );
      await expect(make({ name: "setup" })).rejects.toThrow("has run already");
    },
    5 * MINUTES,
  );

  test(
    "one value that differs from the manifest is found, and corrected one hour later",
    async () => {
      expect(await check("launch")).toBe(false);
      expect(said()).toContain("NVDA: budget of ABOVE");
      expect(await check("canary", "final")).toBe(false);
      expect(said()).toContain("timelock: the delay of this phase");
      const correct = { name: "correct", budgets: "canary" } as const;
      await expect(make(correct)).rejects.toThrow("nothing changes");

      writeManifest((raw) => {
        raw.bounties.close = "3000000";
        raw.assets.TSLA.volBps = 400;
      });
      expect(await check()).toBe(false);
      expect(said()).toContain("NOTICE: the manifest was changed after the deploy");
      expect(said()).toContain("TSLA: volatility");
      const { batch } = await sign(correct);
      expect(batch.words.slice(1)).toEqual([
        expect.stringMatching(/- TSLA: .*volatility 4%/),
        "   - Bounties: 3 USDC for settling a close, 1 USDC for settling its markets.",
        expect.stringMatching(/- IN ALL: 140 USDC for each market of TSLA\. /),
      ]);
      expect(castLine()).toContain("0x"); // too early: the timelock refuses it
      await wait(HOUR);
      expect(castLine()).toBe("sent");
      expect(await check()).toBe(true);

      writeManifest();
      await sign(correct);
      await wait(HOUR);
      expect(castLine()).toBe("sent");
      expect(await check()).toBe(true);
      expect(said()).toContain(
        "proposals       3 executed so far, each from a file of launch:batch",
      );
    },
    5 * MINUTES,
  );

  test(
    "the calendar is corrected in a proposal of its own",
    async () => {
      const correct = { name: "correct", budgets: "canary" } as const;
      writeManifest((raw) => {
        raw.calendar.quarters.push("2027Q2");
        raw.bounties.close = "3000000";
      });
      const { batch, files } = await sign(correct);
      expect(batch.words).toHaveLength(4);
      expect(files).toEqual(
        ["", "-execute", "-execute-2"].map((x) => `contracts/launch-rehearsal/correct${x}.json`),
      );
      expect(said()).toContain("in Git Bash, proposal 2 of 2:");
      await wait(HOUR);
      const [calendarFirst, rest] = [castLine(0), castLine(1)];
      expect([calendarFirst, rest]).toEqual(["sent", "sent"]);
      expect(await check()).toBe(true);
      writeManifest();
      await sign(correct); // the ten days after the last quarter are looked at, and closed again
      await wait(HOUR);
      expect([castLine(0), castLine(1)]).toEqual(["sent", "sent"]);
      expect(await check()).toBe(true);
    },
    5 * MINUTES,
  );

  test(
    "a multisig that got another threshold since then is found",
    async () => {
      const guardian = safes.guardian as Address;
      const slot = { address: guardian, index: toHex(4, { size: 32 }) };
      await node.test.setStorageAt({ ...slot, value: toHex(1, { size: 32 }) });
      expect(await check()).toBe(false);
      expect(said()).toContain("MultisigThresholdDiffers");
      await node.test.setStorageAt({ ...slot, value: toHex(2, { size: 32 }) });
      expect(await check()).toBe(true);
    },
    5 * MINUTES,
  );
});

describe("the money", () => {
  test(
    "goes in after a test deposit, of which a part has come back",
    async () => {
      await expect(make({ name: "fund" })).rejects.toThrow("make the test deposit");
      const treasury = safes.treasury as Address;
      await expect(make({ name: "book" })).rejects.toThrow("nothing to book");
      await sign({ name: "test-deposit" });
      expect(await shares(treasury)).toBe(9_999_000n);
      await expect(make({ name: "fund" })).rejects.toThrow("take a part of the test deposit back");
      const before = await node.usdgOf(treasury);
      await sign({ name: "test-withdrawal" });
      await expect(make({ name: "resume" })).rejects.toThrow("--fund comes before listing");
      // Half of the 10 USDC, less the exit fee of 0.25%.
      expect((await node.usdgOf(treasury)) - before).toBe(4_987_500n);
      await expect(make({ name: "test-withdrawal" })).rejects.toThrow("use --withdraw all");

      await sign({ name: "fund" });
      expect(said()).toContain("Never send USDC to the pool with a plain transfer");
      expect(await pool("freeCash")).toBe(5_000_000_000n);
      await expect(make({ name: "fund" })).rejects.toThrow("use --top-up");
      await sign({ name: "top-up", amount: 250_000_000n });
      expect(await pool("freeCash")).toBe(5_250_000_000n);

      await sign({ name: "bounties" });
      const read = { address: a.router, abi: built("FeeRouter").abi } as const;
      const bounties = await node.client.readContract({ ...read, functionName: "bountyFund" });
      expect(bounties).toBe(BigInt(m.pool.bountyFund));
      await expect(make({ name: "bounties" })).rejects.toThrow("all that the manifest says");
      expect(await check()).toBe(true);
      expect(said()).toContain("nothing to do: the pool holds 5,250 USDC");
      expect(said()).toContain("listing         is PAUSED");
      // Opened by the guardian it is right.
      await sign({ name: "resume" });
      expect(await check()).toBe(true);
      expect(said()).toContain("listing         is open");
    },
    5 * MINUTES,
  );

  test(
    "the launch check finds the contracts, the settings, the money and the markets in order, and says what is not",
    async () => {
      const open = async () => {
        const findings = await chainFindings(await openDeployment(path), path, print);
        expect(findings.map((f) => f.item)).toEqual([
          "contracts",
          "views",
          "settings",
          "money",
          "deposits",
          "markets",
        ]);
        return Object.fromEntries(
          findings.filter((f) => f.problem !== null).map((f) => [f.item, f.problem]),
        );
      };
      expect(await open()).toEqual({});
      writeManifest((raw) => {
        raw.bounties.close = "3000000";
      });
      expect(await open()).toEqual({ settings: "launch:post-config fails: see above" });
      writeManifest();
      const code = (await node.client.getCode({ address: a.oracle })) as Hex;
      await node.test.setCode({ address: a.oracle, bytecode: `${code}00` });
      expect((await open()).contracts).toContain("SettlementOracle differ from this build");
      await node.test.setCode({ address: a.oracle, bytecode: code });
    },
    5 * MINUTES,
  );

  test(
    "USDG that somebody sent with a plain transfer is counted after all",
    async () => {
      const transfer = encodeFunctionData({
        abi: parseAbi(["function transfer(address to, uint256 amount)"]),
        functionName: "transfer",
        args: [a.pool, 700_000_000n],
      });
      await node.execSafe(m.multisigs.treasury, USDC, transfer);
      expect(await check()).toBe(true);
      expect(said()).toContain("700 USDC came by a plain transfer: bun run launch:batch --book");
      const [cash, supply] = [await pool("freeCash"), await pool("totalSupply")];
      await sign({ name: "book" });
      expect(said()).toContain("700 USDC are booked.");
      expect(await pool("freeCash")).toBe(cash + 700_000_000n);
      expect(await pool("totalSupply")).toBe(supply);
      await expect(make({ name: "book" })).rejects.toThrow("nothing to book");
    },
    5 * MINUTES,
  );

  test(
    "comes out again to the treasury, down to a level at which the check asks for more",
    async () => {
      const treasury = safes.treasury as Address;
      const [cash, before, supply] = [
        await pool("freeCash"),
        await node.usdgOf(treasury),
        await pool("totalSupply"),
      ];
      // 2,000 USDC at today's value.
      const part = (2_000_000_000n * supply) / cash;
      await sign({ name: "withdraw", shares: part });
      const got = (await node.usdgOf(treasury)) - before;
      expect(Number(got)).toBeCloseTo(1_995_000_000, -3);
      expect(await check()).toBe(true);
      expect(said()).toMatch(/Top up 1,04\d USDC: the pool holds 3,95\d/);
      await sign({ name: "top-up", amount: 1_050_000_000n });
      expect(await check()).toBe(true);
      expect(said()).toContain("nothing to do");
    },
    5 * MINUTES,
  );

  test(
    "listing stops and goes on with the guardian, and stops also while a value is wrong",
    async () => {
      const paused = () =>
        node.client.readContract({
          ...{ address: a.factory, abi: marketFactoryAbi, functionName: "listingPaused" },
        });
      await sign({ name: "pause" });
      expect(await paused()).toBe(true);
      expect(await check()).toBe(true);
      expect(said()).toContain("listing         is PAUSED");
      await sign({ name: "resume" });
      expect(await paused()).toBe(false);
      writeManifest((raw) => {
        raw.bounties.close = "3000000";
      });
      await make({ name: "pause" });
      await expect(make({ name: "resume" })).rejects.toThrow("fails on a copy of the chain");
      writeManifest();
    },
    5 * MINUTES,
  );
});

describe("the launch day", () => {
  const DAY = "2027-02-10";
  const session = calendar.sessionsBetween(DAY, DAY)[0] as calendar.Session;
  const listed: Address[] = [];
  const list = (token: Address) =>
    node.send(a.factory, marketFactoryAbi as Abi, "listDay", [token, session.dayId]);

  test(
    "is listed by anybody, in full, and not while the guardian leaves it out",
    async () => {
      const now = BigInt(session.openTs - 6 * HOUR);
      await node.test.setNextBlockTimestamp({ timestamp: now });
      const { abi } = built("MockProxy");
      for (const { clFeed } of Object.values(m.assets))
        await node.send(clFeed, abi, "push", [18_812_000_000n, now]);
      await sign({ name: "skip", ticker: "TSLA", day: DAY });
      expect(said()).toContain(`1. TSLA is not listed for ${DAY}.`);
      expect(await check()).toBe(true);
      expect(said()).toContain(`days left out   TSLA ${DAY}`);
      const tsla = m.assets.TSLA?.token as Address;
      const listing = node.client.simulateContract({
        ...{ address: a.factory, abi: marketFactoryAbi, functionName: "listDay" },
        args: [tsla, session.dayId],
      });
      await expect(listing).rejects.toThrow("DaySkipped");
      await sign({ name: "unskip", ticker: "TSLA", day: DAY });
      for (const { token } of Object.values(m.assets)) {
        await list(token);
        const read = { address: a.factory, abi: marketFactoryAbi } as const;
        const args = [token, session.dayId] as const;
        listed.push(
          ...(await node.client.readContract({ ...read, functionName: "marketsOf", args })),
        );
      }
      expect(listed).toHaveLength(9);
      expect(await pool("reserved")).toBe(1_260_000_000n);
      const skip = make({ name: "skip", ticker: "all", day: DAY });
      await expect(skip).rejects.toThrow("NVDA is listed for 2027-02-10 already");
      // The day's budgets left the free cash, and the pool has lost nothing.
      expect(await check()).toBe(true);
      expect(said()).toContain("nothing to do");
      expect(said()).toContain("1,260 USDC are in open markets");
    },
    5 * MINUTES,
  );

  test(
    "a day with markets keeps its times, and the day after it needs the guardian before a correction",
    async () => {
      const correct = { name: "correct", budgets: "canary" } as const;
      const next = calendar.sessionFor("2027-02-11") as calendar.Session;
      const slotOf = (day: number) =>
        keccak256(encodeAbiParameters([{ type: "uint32" }, { type: "uint256" }], [day, 0n]));
      const write = (s: calendar.Session, closeTs: number) =>
        node.test.setStorageAt({
          ...{ address: a.calendar, index: slotOf(s.dayId) },
          value: toHex((BigInt(closeTs) << 64n) | BigInt(s.openTs), { size: 32 }),
        });
      await write(session, session.closeTs - 3 * HOUR);
      expect(await check()).toBe(true);
      expect(said()).toContain(`NOTICE: the markets of ${DAY} were listed with other times`);
      await expect(make(correct)).rejects.toThrow(`CANNOT BE CHANGED: ${DAY}`);
      expect((await make({ name: "pause" })).files).toHaveLength(1);

      await write(next, next.closeTs - 3 * HOUR);
      expect(await check()).toBe(false);
      expect(said()).toContain(`calendar: day ${next.dayId}`);
      await expect(make(correct)).rejects.toThrow("--skip all 2027-02-11, or --pause");
      const skip = { ticker: "all", day: "2027-02-11", to: "2027-02-12" };
      await sign({ name: "skip", ...skip });
      const { batch } = await make(correct);
      expect(batch.words[1]).toContain("1 days from 2027-02-11 to 2027-02-11");
      expect(said()).toContain("2027-02-11 has to stay left out");

      await sign({ name: "unskip", ...skip });
      await write(session, session.closeTs);
      await write(next, next.closeTs);
      expect(await check()).toBe(true);
    },
    5 * MINUTES,
  );

  test(
    "trades that lower the pool's worst case ask for no money",
    async () => {
      const { abi } = built("MockUSDG");
      const market = built("LMSRMarket").abi;
      const trader = "0x000000000000000000000000000000000000c1a5";
      await node.test.setBalance({ address: trader, value: 10n ** 18n });
      await node.send(USDC, abi, "mint", [trader, 10_000_000_000n]);
      const value = () =>
        node.client.readContract({
          ...{ address: a.pool, abi: housePoolAbi, functionName: "navInstant" },
        });
      const before = await value();
      expect(await check()).toBe(true);
      const answer = advice();
      const limit = 200_000_000n;
      for (const at of listed) {
        await node.send(USDC, abi, "approve", [at, limit], trader);
        const args = [0, 50_000_000n, limit, BigInt(session.openTs), trader];
        const call = {
          address: at,
          abi: market,
          functionName: "buy",
          args,
          account: trader,
        } as const;
        await node.client.simulateContract(call);
        await node.send(at, market, "buy", args, trader);
      }
      const now = await value();
      expect(now).toBeLessThan(before);
      expect(await check()).toBe(true);
      // The answer is the one from before the trades: the budgets count in full until the sweeps.
      expect(said()).toContain("with the trades so far, if all 9 traded markets go against it");
      expect(advice()).toBe(answer);
      expect(answer).toStartWith("nothing to do");
      await expect(make({ name: "fund" })).rejects.toThrow("the opening is over");
    },
    5 * MINUTES,
  );

  test(
    "every emergency file is written also when the RPC refuses to search old blocks",
    async () => {
      const raise = await sign({ name: "budgets", budgets: "launch" });
      const id = raise.batch.ids[0] as Hex;
      const provider = without(node.rpc, "eth_getLogs");
      process.env[m.chain.rpcEnv] = provider.rpc;
      try {
        const kinds: Kind[] = [
          { name: "pause" },
          { name: "cancel", id, by: "guardian" },
          { name: "withdraw", shares: 1_000_000n },
          { name: "withdraw", shares: "now" },
          { name: "withdraw", shares: "all" },
          { name: "skip", ticker: "all", day: "2027-02-11" },
          { name: "unskip", ticker: "all", day: "2027-02-11" },
          { name: "void", markets: [listed[0] as Address], reason: "The exchange is closed." },
        ];
        for (const kind of kinds) expect((await make(kind)).files).toHaveLength(1);
        const unknown = { name: "cancel", id: `0x${"12".repeat(32)}`, by: "owner" } as const;
        await expect(make(unknown)).rejects.toThrow("is pending");
        await expect(make({ name: "resume" })).rejects.toThrow("eth_getLogs is refused");
      } finally {
        process.env[m.chain.rpcEnv] = node.rpc;
        provider.stop();
      }
      await sign({ name: "cancel", id, by: "guardian" });
      expect(await check()).toBe(true);
    },
    5 * MINUTES,
  );

  test(
    "one market is voided by the guardian with a reason that anybody can check",
    async () => {
      const reason = "The exchange stays closed today, announced at 6:40 ET.";
      const market = listed[0] as Address;
      const kind = (markets: Address[]) => ({ name: "void", markets, reason }) as const;
      await expect(make(kind([market, a.pool]))).rejects.toThrow("not a market of our factory");
      // By the day alone: every open market of it, with the reason that is there for a chain that stood still.
      const byDay = { name: "void", markets: [], reason: HALT_REASON, day: DAY } as const;
      const { batch } = await make({ ...byDay, markets: [] });
      expect(batch.transactions).toHaveLength(listed.length);
      expect(said()).toContain("the chain's time 20");
      const other = make({ ...byDay, markets: [], day: "2027-03-10" });
      await expect(other).rejects.toThrow("no market of 2027-03-10 is open");
      const { receipt } = await sign(kind([market]));
      expect(said()).toContain(
        `market          ${market}: NVDA, trading day ${DAY}, made by our factory: yes`,
      );
      expect(said()).toContain(
        `NVDA, trading day ${DAY}, market \`${market}\`. Reason: "${reason}"`,
      );
      const [event] = await node.client.getContractEvents({
        ...{ address: a.factory, abi: marketFactoryAbi, eventName: "GuardianVoided" },
        fromBlock: receipt.blockNumber,
      });
      const hash = spawnSync("cast", ["keccak", reason], { encoding: "utf8" }).stdout.trim();
      expect(event?.args).toEqual({ market, reasonHash: hash as Hex });
      expect(said()).toContain(hash);
      await expect(make(kind([market]))).rejects.toThrow("void already");

      await node.test.setNextBlockTimestamp({ timestamp: BigInt(session.openTs) });
      await node.test.mine({ blocks: 1 });
      await expect(make(kind([listed[1] as Address]))).rejects.toThrow("has ended");
      // What the day costs shows with its sweeps.
      expect(await check()).toBe(true);
      expect(advice()).toStartWith("look again after tonight's last sweep");
    },
    5 * MINUTES,
  );
});

describe("after the launch day", () => {
  /** Proposed by the owner, executed by anybody once the delay is over, and not before. */
  /** Returns what launch:batch has printed. */
  async function propose(kind: Kind, delay: number): Promise<string> {
    const { batch, files } = await sign(kind);
    const printed = said();
    expect(batch.wait).toBe(BigInt(delay));
    expect(await check()).toBe(false);
    expect(lines.at(-1)).toStartWith("1 PROPOSAL PENDING: anybody can execute");
    expect(lines.at(-1)).toEndWith(`bun run launch:batch --cancel ${batch.ids[0]}`);
    const [execute] = callsOf(files[1] as string) as [{ to: Address; data: Hex }];
    await expect(node.sendRaw(execute.to, execute.data)).rejects.toThrow();
    await expect(make(kind)).rejects.toThrow("a proposal is pending");
    await expect(make({ name: "resume" })).rejects.toThrow("before listing goes on");
    await wait(delay);
    await node.sendRaw(execute.to, execute.data);
    return printed;
  }
  const raise = { name: "budgets", budgets: "launch" } as const;

  test(
    "the budgets rise one hour after the proposal, also when an earlier one was cancelled",
    async () => {
      const { batch } = await sign(raise);
      await sign({ name: "cancel", id: batch.ids[0] as Hex, by: "owner" });
      expect(await check()).toBe(true);
      await propose(raise, HOUR);
      expect(await check("launch")).toBe(true);
      expect(await check("canary")).toBe(false);
    },
    5 * MINUTES,
  );

  test(
    "they go down again, and up again",
    async () => {
      await propose({ name: "budgets", budgets: "canary" }, HOUR);
      expect(await check("canary")).toBe(true);
      await propose(raise, HOUR);
      expect(await check("launch")).toBe(true);
    },
    5 * MINUTES,
  );

  test(
    "the final delay is 48 hours, and nothing older is left",
    async () => {
      await propose({ name: "final-delay" }, HOUR);
      expect(await check("launch", "final")).toBe(true);
      const delay = await node.client.readContract({
        ...{ address: a.timelock, abi: timelock.timelockAbi, functionName: "minDelay" },
      });
      expect(delay).toBe(172_800n);
    },
    5 * MINUTES,
  );

  test(
    "all shares can go into the queue at any time",
    async () => {
      const own = await shares(safes.treasury as Address);
      await sign({ name: "withdraw", shares: "all" });
      expect(await shares(safes.treasury as Address)).toBe(0n);
      expect(await pool("queuedShares")).toBe(own);
      expect(await check("launch", "final")).toBe(true);
      // Anybody's request waits in the queue now, so it is a line of its own. The advice counts on what is left without it.
      expect(said()).toMatch(/^on its way out {2}[\d,.]+ USDC: this money waits in the queue/m);
      expect(advice()).toStartWith("look again after tonight's last sweep");
    },
    5 * MINUTES,
  );

  test(
    "the full fee comes on its day, by a proposal signed two days before, and every check then expects it",
    async () => {
      const { endDate } = m.fees.launchPeriod;
      const day = calendar.etToUtcSeconds(endDate, 0, 0);
      const time = async () => Number((await node.client.getBlock()).timestamp);
      const from = day - 48 * HOUR;
      if ((await time()) < from) {
        await expect(make({ name: "full-fee" })).rejects.toThrow(`announced for ${endDate}`);
        await wait(from - (await time()));
      }
      expect(await check("launch", "final")).toBe(true);
      expect(said()).toContain("NOTICE: ");
      expect(said()).toContain("bun run launch:batch --full-fee");
      await propose({ name: "full-fee" }, 172_800);
      const fees = await node.client.readContract({
        ...{ address: a.factory, abi: marketFactoryAbi, functionName: "fees" },
      });
      expect(fees).toEqual([m.fees.baseFeeBps, m.fees.rampMaxBps]);
      expect(await check("launch", "final")).toBe(true);
      expect(said()).not.toContain("launch:batch --full-fee");
      // A correction does not take it back.
      await expect(make({ name: "correct", budgets: "launch" })).rejects.toThrow("nothing changes");
    },
    5 * MINUTES,
  );

  // From here on the check never passes again: this proposal stays one that no file had.
  test(
    "a proposal that ran and that no file had is found, though every value is right",
    async () => {
      const args = [BigInt(m.bounties.listing)] as const;
      const call = { abi: marketFactoryAbi, functionName: "setListingBounty", args } as const;
      const calls = [{ to: a.factory, data: encodeFunctionData(call) }];
      const { executionData, id } = proposal(calls, "by hand", "0x02");
      await byHand("propose", [MODE, executionData, 172_800n]);
      await wait(172_800);
      await byHand("execute", [MODE, executionData]);
      expect(await check("launch", "final")).toBe(false);
      expect(said()).toContain(`proposal ${id} was executed, and no file of this checkout had it`);
      expect(said()).toContain("   - Bounty for listing: 1 USDC.");
      expect(said()).not.toContain("A VALUE DIFFERS");
      expect(lines.at(-1)).toStartWith("1 PROPOSAL RAN THAT NO FILE OF THIS CHECKOUT HAD");
    },
    5 * MINUTES,
  );

  test(
    "Coinbase moves to another registry: new views, and no day is listed twice",
    async () => {
      const correct = { name: "correct", budgets: "launch" } as const;
      const former = m.assets;
      const registry = await node.create("MockOracleRegistry", [], "MockB20");
      const code = (await node.client.getCode({ address: registry })) as Hex;
      // As when contracts/config/chain.8453.json has the new one. afterAll puts the real one back.
      Object.assign(PINNED.oracleRegistry, { address: registry, codeHash: keccak256(code) });
      await expect(madeViews()).rejects.toThrow("the hub still has the registry");
      const moves = await propose({ name: "registry" }, 172_800);
      expect(moves).toContain(`read Coinbase's registry at ${registry}. The views that are there`);
      expect(await madeViews()).toBe(true);
      const { views, formerViews } = readDeployment(LOCAL_DEPLOYED_PATH);
      for (const [ticker, { token }] of Object.entries(former)) {
        expect(formerViews?.[ticker]).toEqual([token]);
        expect(views[ticker]).not.toBe(token);
      }

      // The old view can list until the batch is executed, and the new one would list the same days again.
      const refused = await make(correct).catch((e: Error) => e.message);
      const [, ticker, day, to] = /--skip (NVDA) (\S{10})\.\.(\S{10})/.exec(String(refused)) ?? [];
      expect(refused).toContain("the guardian comes first, or a day would be listed twice");
      expect([ticker, String(refused).split("--skip").length - 1]).toEqual(["NVDA", 3]);
      const range = { ticker: "all", day: day as string, to: to as string };
      expect(refused).toContain("--new-views");
      // Without that word a skip is for the former views as well: they would list nothing until the batch is executed.
      const both = await make({ name: "skip", ...range });
      const alone = await make({ name: "skip", ...range, newViews: true });
      expect(both.batch.words.join()).toContain("NVDA (former view) is not listed for");
      expect(alone.batch.words.join()).not.toContain("former view");
      await sign({ name: "skip", ...range, newViews: true });

      const corrects = await propose(correct, 172_800);
      expect(corrects).toMatch(/stock {11}NVDA, its FORMER view 0x\w{40}, made by our hub: yes/);
      const assetOf = (token: Address) =>
        node.client.readContract({
          ...{ address: a.allowList, abi: stockTokenAllowListAbi, functionName: "asset" },
          args: [token],
        });
      for (const [name, { token }] of Object.entries(former)) {
        expect((await assetOf(token)).listed).toBe(false);
        expect((await assetOf(views[name] as Address)).listed).toBe(true);
      }
    },
    5 * MINUTES,
  );

  test("no deploy starts while a rehearsal's file lies among the real ones", async () => {
    const file = join(CONTRACTS_DIR, FILES.live, "fund-of-a-test.json");
    writeFileSync(file, textOf(`contracts/${FILES.local}/fund.json`));
    try {
      await expect(deployNow()).rejects.toThrow("delete fund-of-a-test.json");
    } finally {
      rmSync(file, { force: true });
    }
  });
});
