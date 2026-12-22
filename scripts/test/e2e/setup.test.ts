// From the deploy to a funded pool and beyond, as the team does it: launch:batch writes a file, the owners of a real Safe 1.5.0
// approve it, the Safe executes it through the multi-send contract that its app uses, and launch:post-config looks at the
// result. Against a local node with chain id 4663. Needs `forge build`.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calendar, housePoolAbi, marketFactoryAbi, timelock } from "@closari/core";
import {
  type Abi,
  type Address,
  concat,
  encodeFunctionData,
  encodePacked,
  type Hex,
  parseAbi,
  size,
} from "viem";
import { type Kind, MODE, proposal, type Transaction } from "../../launch/batch.ts";
import { deploy, LOCAL_DEPLOYED_PATH, readRepository } from "../../launch/deploy.ts";
import { committedHashes } from "../../launch/hashes.ts";
import { type CompleteManifest, PINNED, readManifest } from "../../launch/input.ts";
import { makeBatch } from "../../launch/make-batch.ts";
import { postConfig } from "../../launch/post-config.ts";
import { type Addresses, CONTRACTS_DIR, predict } from "../../launch/predict.ts";
import { completeJson, type RawManifest } from "../../launch/testing.ts";
import { built, type Local, MULTI_SEND, type Multisig, startLocal4663 } from "./chain.ts";

const PORT = 18615;
const MINUTES = 60_000;
const USDG = PINNED.usdg.address;

let node: Local;
let folder: string;
let path: string;
let m: CompleteManifest;
let a: Addresses;
const lines: string[] = [];
const print = (line: string) => lines.push(line);
const said = () => lines.join("\n");

function writeManifest(
  safes: Record<string, Address>,
  change: (raw: RawManifest) => void = () => {},
) {
  const raw = completeJson();
  for (const [role, address] of Object.entries(safes)) raw.multisigs[role].address = address;
  change(raw);
  writeFileSync(path, JSON.stringify(raw));
}
const safes: Record<string, Address> = {};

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
const fileOf = (name: string) =>
  JSON.parse(readFileSync(join(CONTRACTS_DIR, "..", name), "utf8")) as {
    transactions: Transaction[];
  };
/** What the app does with a file of the Transaction Builder: one transaction of the Safe, with a delegate call to multi-send. */
function sign(role: keyof CompleteManifest["multisigs"], file: string) {
  const packed = concat(
    fileOf(file).transactions.map(({ to, data }) =>
      encodePacked(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [0, to, 0n, BigInt(size(data)), data],
      ),
    ),
  );
  const abi = parseAbi(["function multiSend(bytes transactions) payable"]);
  const data = encodeFunctionData({ abi, functionName: "multiSend", args: [packed] });
  return node.execSafe(m.multisigs[role] as Multisig, MULTI_SEND, data, 1);
}
/** What anybody does with a file. */
async function sendAll(file: string): Promise<void> {
  for (const { to, data } of fileOf(file).transactions) await node.sendRaw(to, data);
}
const wait = async (seconds: number) => {
  await node.test.increaseTime({ seconds });
  await node.test.mine({ blocks: 1 });
};
const pool = <N extends "freeCash" | "totalSupply">(functionName: N) =>
  node.client.readContract({ address: a.pool, abi: housePoolAbi, functionName });
const shares = (of: Address) =>
  node.client.readContract({
    ...{ address: a.pool, abi: housePoolAbi, functionName: "balanceOf", args: [of] },
  });

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "closari-setup-"));
  path = join(folder, "manifest.json");
  node = await startLocal4663(PORT);
  await node.installSafes();
  const { multisigs } = completeJson();
  for (const role of ["owner", "guardian", "treasury"])
    safes[role] = await node.makeSafe(multisigs[role]);
  writeManifest(safes);
  m = readManifest(path).manifest;
  a = predict(m.deployer, m.clsr.stakingDeployer).addresses;
  await node.prepare(m, 18_812_000_000n);
  process.env[m.chain.rpcEnv] = node.rpc;
  const mint = { abi: built("MockUSDG").abi, args: [safes.treasury, 20_000_000_000n] };
  await node.send(USDG, mint.abi, "mint", mint.args);
  await deploy(
    { manifest: path, staking: false, broadcast: true, goesOn: false, signer: ["--unlocked"] },
    { print, ask: (q) => q.split("type: ")[1] ?? null },
    { ...readRepository(), codeHashes: committedHashes() },
  );
}, 5 * MINUTES);

afterAll(async () => {
  await node?.stop();
  rmSync(folder, { recursive: true, force: true });
  rmSync(LOCAL_DEPLOYED_PATH, { force: true });
});

describe("the setup", () => {
  test(
    "has to come before the money, and the check fails before it",
    async () => {
      await expect(make({ name: "test-deposit" })).rejects.toThrow("the setup comes before this");
      expect(await check()).toBe(false);
      expect(said()).toContain("WrongValue");
    },
    5 * MINUTES,
  );

  test(
    "a proposal that is left over stops it, and one that a manifest cannot carry out writes no file",
    async () => {
      // Somebody proposed by hand while there was no delay.
      const call = encodeFunctionData({
        abi: marketFactoryAbi,
        functionName: "setListingBounty",
        args: [0n],
      });
      const { executionData, id } = proposal([{ to: a.factory, data: call }], "by hand", "0x01");
      const abi = timelock.timelockAbi;
      const propose = { abi, functionName: "propose", args: [MODE, executionData, 0n] } as const;
      await node.execSafe(m.multisigs.owner, a.timelock, encodeFunctionData(propose));
      await expect(make({ name: "setup" })).rejects.toThrow("cancel it before the setup");
      expect(said()).toContain(`proposal ${id} is pending`);
      const cancel = encodeFunctionData({ abi, functionName: "cancel", args: [id] });
      await node.execSafe(m.multisigs.guardian, a.timelock, cancel);

      const file = join(CONTRACTS_DIR, "launch/local/setup.json");
      rmSync(file, { force: true });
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
      const { batch, files } = await make({ name: "setup" });
      expect(files).toEqual(["contracts/launch/local/setup.json"]);
      expect(said()).toContain("10. The timelock's delay becomes 1 h.");
      const receipt = await sign("owner", files[0] as string);
      console.log(`      the setup used ${receipt.gasUsed} gas`);
      // A quarter of the 32,000,000 that a transaction may use on an Arbitrum chain.
      expect(receipt.gasUsed).toBeLessThan(8_000_000n);
      const state = { address: a.timelock, abi: timelock.timelockAbi } as const;
      const args = [batch.id as Hex] as const;
      const operation = { ...state, functionName: "operationState", args } as const;
      expect(await node.client.readContract(operation)).toBe(timelock.OPERATION.done);
      expect(await check()).toBe(true);
      expect(said()).toContain("no proposal is pending");
      await expect(make({ name: "setup" })).rejects.toThrow("has run already");
    },
    5 * MINUTES,
  );

  test(
    "one value that differs from the manifest is found",
    async () => {
      writeManifest(safes, (raw) => (raw.bounties.close = "3000000"));
      expect(await check()).toBe(false);
      expect(said()).toContain("bounties: close");
      writeManifest(safes);
      expect(await check("launch")).toBe(false);
      expect(said()).toContain("NVDA: budget of ABOVE");
      expect(await check("canary", "final")).toBe(false);
      expect(said()).toContain("timelock: the delay of this phase");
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
      await sign("treasury", (await make({ name: "test-deposit" })).files[0] as string);
      expect(await shares(treasury)).toBe(9_999_000n);
      await expect(make({ name: "fund" })).rejects.toThrow("take a part of the test deposit back");
      const before = await node.usdgOf(treasury);
      await sign("treasury", (await make({ name: "test-withdrawal" })).files[0] as string);
      // Half of the 10 USDG, less the exit fee of 0.25%.
      expect((await node.usdgOf(treasury)) - before).toBe(4_987_500n);

      await expect(make({ name: "test-withdrawal" })).rejects.toThrow("use the queue");

      const { files } = await make({ name: "fund" });
      expect(said()).toContain("Never send USDG to the pool with a plain transfer");
      await sign("treasury", files[0] as string);
      expect(await pool("freeCash")).toBe(5_000_000_000n);
      await expect(make({ name: "fund" })).rejects.toThrow("use --top-up");
      await sign(
        "treasury",
        (await make({ name: "top-up", amount: 250_000_000n })).files[0] as string,
      );
      expect(await pool("freeCash")).toBe(5_250_000_000n);

      await sign("treasury", (await make({ name: "bounties" })).files[0] as string);
      const read = { address: a.router, abi: built("FeeRouter").abi } as const;
      const bounties = await node.client.readContract({ ...read, functionName: "bountyFund" });
      expect(bounties).toBe(BigInt(m.pool.bountyFund));
      expect(await check()).toBe(true);
      expect(said()).toContain("5250000000");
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
      await node.execSafe(m.multisigs.treasury, USDG, transfer);
      const [cash, supply] = [await pool("freeCash"), await pool("totalSupply")];
      const { files } = await make({ name: "book" });
      expect(said()).toContain("700 USDG that reached the pool by a plain transfer");
      await sign("treasury", files[0] as string);
      expect(await pool("freeCash")).toBe(cash + 700_000_000n);
      expect(await pool("totalSupply")).toBe(supply);
      await expect(make({ name: "book" })).rejects.toThrow("nothing to book");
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
      await sign("guardian", (await make({ name: "pause" })).files[0] as string);
      expect(await paused()).toBe(true);
      await sign("guardian", (await make({ name: "resume" })).files[0] as string);
      expect(await paused()).toBe(false);
      writeManifest(safes, (raw) => (raw.bounties.close = "3000000"));
      await make({ name: "pause" });
      await expect(make({ name: "resume" })).rejects.toThrow("fails on a copy of the chain");
      writeManifest(safes);
    },
    5 * MINUTES,
  );
});

describe("the launch day", () => {
  const DAY = "2027-02-10";
  const session = calendar.sessionsBetween(DAY, DAY)[0] as calendar.Session;
  const listed: Address[] = [];

  test(
    "is listed by anybody, in full, with the pool's opening amount",
    async () => {
      const now = BigInt(session.openTs - 6 * 3_600);
      await node.test.setNextBlockTimestamp({ timestamp: now });
      const { abi } = built("MockProxy");
      for (const { token, clFeed } of Object.values(m.assets)) {
        await node.send(clFeed, abi, "push", [18_812_000_000n, now]);
        await node.send(a.factory, marketFactoryAbi as Abi, "listDay", [token, session.dayId]);
        const read = { address: a.factory, abi: marketFactoryAbi } as const;
        const args = [token, session.dayId] as const;
        listed.push(
          ...(await node.client.readContract({ ...read, functionName: "marketsOf", args })),
        );
      }
      expect(listed).toHaveLength(9);
      const read = { address: a.pool, abi: housePoolAbi, functionName: "reserved" } as const;
      expect(await node.client.readContract(read)).toBe(1_260_000_000n);
    },
    5 * MINUTES,
  );

  test(
    "one market is voided by the guardian with a reason that anybody can check",
    async () => {
      const reason = "The exchange stays closed today, announced at 6:40 ET.";
      const market = listed[0] as Address;
      const stranger = a.pool;
      const kind = (markets: Address[]) => ({ name: "void", markets, reason }) as const;
      await expect(make(kind([market, stranger]))).rejects.toThrow("not a market of our factory");
      const { files } = await make(kind([market]));
      expect(said()).toContain(
        `NVDA, trading day ${DAY}, market \`${market}\`. Reason: "${reason}"`,
      );
      const { blockNumber } = await sign("guardian", files[0] as string);
      const [event] = await node.client.getContractEvents({
        ...{ address: a.factory, abi: marketFactoryAbi, eventName: "GuardianVoided" },
        fromBlock: blockNumber,
      });
      const hash = spawnSync("cast", ["keccak", reason], { encoding: "utf8" }).stdout.trim();
      expect(event?.args).toEqual({ market, reasonHash: hash as Hex });
      expect(said()).toContain(hash);
      await expect(make(kind([market]))).rejects.toThrow("void already");

      await node.test.setNextBlockTimestamp({ timestamp: BigInt(session.openTs) });
      await node.test.mine({ blocks: 1 });
      await expect(make(kind([listed[1] as Address]))).rejects.toThrow("has ended");
    },
    5 * MINUTES,
  );
});

describe("after the launch day", () => {
  /** Proposed by the owner, executed by anybody once the delay is over, and not before. */
  async function propose(kind: Kind, delay: number): Promise<void> {
    const { batch, files } = await make(kind);
    expect(batch.wait).toBe(BigInt(delay));
    const [first, second] = files as [string, string];
    await sign("owner", first);
    expect(await check()).toBe(false);
    expect(said()).toContain(`proposal ${batch.id} is pending`);
    await expect(sendAll(second)).rejects.toThrow();
    await expect(make(kind)).rejects.toThrow("a proposal is pending");
    await wait(delay);
    await sendAll(second);
  }

  test(
    "the budgets rise one hour after the proposal",
    async () => {
      await propose({ name: "budgets" }, 3_600);
      expect(await check("launch")).toBe(true);
      expect(await check("canary")).toBe(false);
    },
    5 * MINUTES,
  );

  test(
    "the final delay is 48 hours, and nothing older is left",
    async () => {
      await propose({ name: "final-delay" }, 3_600);
      expect(await check("launch", "final")).toBe(true);
      const delay = await node.client.readContract({
        ...{ address: a.timelock, abi: timelock.timelockAbi, functionName: "minDelay" },
      });
      expect(delay).toBe(172_800n);
    },
    5 * MINUTES,
  );
});
