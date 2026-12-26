// The deploy as an operator runs it, against a local node with chain id 8453: launch:deploy in this process, forge scripts
// unchanged, forge's own linking and broadcast. `live` runs go through a server that hides that the node is anvil, and are
// signed with a public test key of anvil's. Needs `forge build`: the mocks, and the build to compare with.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Address,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  toHex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  checkCode,
  deployedContracts,
  deployValues,
  linkedLibraries,
  stakingCodeHash,
  stakingContract,
} from "../../launch/code.ts";
import { type Deployment, deploy, type Options, type Repository } from "../../launch/deploy.ts";
import { LOCAL_DEPLOYED_PATH } from "../../launch/files.ts";
import { runScript } from "../../launch/forge.ts";
import { committedHashes } from "../../launch/hashes.ts";
import { type CompleteManifest, PINNED, readManifest } from "../../launch/input.ts";
import { CONTRACTS_DIR, type Prediction, predict } from "../../launch/predict.ts";
import { SAFE_VERSIONS } from "../../launch/safe-tx.ts";
import { makeViews, viewAddresses } from "../../launch/stock-views.ts";
import { completeJson, type RawManifest, synthetic } from "../../launch/testing.ts";
import {
  asLiveChain,
  built,
  cutAfter,
  type Local,
  REAL_CODE,
  SAFE_CODE,
  safeAbi,
  startLocalBase,
} from "./chain.ts";

const PORT = 18611;
const OTHER_PORT = 18612;
const MINUTES = 60_000;
// Bun's five seconds are too few for a command on a slow disk, and a test that times out takes the node down for all others.
setDefaultTimeout(2 * MINUTES);
const HOLDER = synthetic(0x71) as Address;
const PRICE8 = 18_812_000_000n;
const TIERS = ["1000", "10000", "100000"].map((t) => `${t}${"0".repeat(18)}`);
/** Accounts 7 and 8 of anvil's public test mnemonic. */
const account = (addressIndex: number) =>
  mnemonicToAccount("test test test test test test test test test test test junk", {
    addressIndex,
  });
const keyOf = (i: number) => toHex(account(i).getHdKey().privateKey as Uint8Array);
const DEPLOYER = account(7).address;
const STAKER = account(8).address;
/** Another guardian multisig, for a manifest that changes. */
const OTHER_GUARDIAN = {
  address: "0x" as Address,
  owners: [0x71, 0x72, 0x73].map((b) => synthetic(b) as Address),
  threshold: 2,
};
type Role = "owner" | "guardian" | "treasury";
/** The manifest's multisigs, once Safe's factories have made them. */
const made = {} as Record<Role, Address>;
/** The owner multisig as Safe's app makes one today, the others as it did before. The same on every node. */
async function makeSafes(on: Local): Promise<void> {
  await on.installSafes();
  const { multisigs } = completeJson();
  made.owner = await on.makeSafe(multisigs.owner);
  made.guardian = await on.makeSafe(multisigs.guardian, { version: "1.4.1" });
  made.treasury = await on.makeSafe(multisigs.treasury, { version: "1.4.1", multichain: false });
  OTHER_GUARDIAN.address = await on.makeSafe(OTHER_GUARDIAN, { version: "1.3.0" });
}

let node: Local;
let folder: string;
let path: string;
let record: string;
let manifest: CompleteManifest;
let prediction: Prediction;
let clean: Hex;
const lines: string[] = [];
const said = () => lines.join("\n");
const REAL_RECORD = join(CONTRACTS_DIR, "deployments/8453.json");
const realRecord = () => (existsSync(REAL_RECORD) ? readFileSync(REAL_RECORD, "utf8") : null);
const recordBefore = realRecord();

function writeManifest(change: (raw: RawManifest) => void = () => {}): void {
  const raw = completeJson();
  raw.deployer = DEPLOYER;
  raw.clsr.stakingDeployer = STAKER;
  for (const [role, address] of Object.entries(made)) raw.multisigs[role].address = address;
  change(raw);
  writeFileSync(path, JSON.stringify(raw));
}
const withToken = (token: Address) => (raw: RawManifest) => {
  raw.clsr.token = token;
  raw.clsr.holder = HOLDER;
  raw.staking.tiers = TIERS;
};
const withOtherGuardian = (raw: RawManifest) => {
  raw.multisigs.guardian = OTHER_GUARDIAN;
};

type Flags = Partial<Pick<Options, "staking" | "broadcast" | "goesOn">>;
/** Types the phrase it is asked for. */
const agrees = (question: string) => question.split("type: ")[1] ?? null;
function run(
  rpc: string,
  signer: string[],
  flags: Flags,
  world: Partial<Repository> = {},
  ask: (question: string) => string | null = agrees,
) {
  lines.length = 0;
  process.env[manifest.chain.rpcEnv] = rpc;
  const options: Options = {
    manifest: path,
    staking: false,
    broadcast: false,
    goesOn: false,
    ...flags,
    signer: flags.broadcast ? signer : [],
  };
  const repository: Repository = {
    commit: "c0".repeat(20),
    changed: "",
    ci: async () => null,
    predictions: [prediction],
    codeHashes: committedHashes(),
    recordPath: record,
    // The network's own parts are not on this node. scripts/launch/outside.test.ts has their check.
    outside: async () => [],
    probe: async () => null,
    ...world,
  };
  return deploy(options, { print: (l) => lines.push(l), ask }, repository);
}
const rehearse = (flags: Flags, on = node, world?: Partial<Repository>) =>
  run(on.rpc, ["--unlocked"], flags, world);
type Fate = Parameters<typeof asLiveChain>[1];
type Other = NonNullable<Parameters<typeof asLiveChain>[2]>;
async function live(
  flags: Flags,
  fate?: Fate,
  world?: Partial<Repository>,
  ask: (question: string) => string | null = agrees,
  other?: Other,
) {
  const chain = asLiveChain(node.rpc, fate, other);
  const key = keyOf(flags.staking ? 8 : 7);
  try {
    return await run(chain.rpc, ["--private-key", key], flags, world, ask);
  } finally {
    await chain.stop();
  }
}
const SEND = { broadcast: true } as const;
const GO_ON = { broadcast: true, goesOn: true } as const;

const nonce = (address: Address = DEPLOYER, on = node) =>
  on.client.getTransactionCount({ address });
const recorded = (at = record) => JSON.parse(readFileSync(at, "utf8")) as Deployment;
const guardian = () =>
  node.client.readContract({
    address: prediction.addresses.factory,
    abi: built("MarketFactory").abi,
    functionName: "guardian",
  });
/** The chain as it was before every deploy, and no record. */
async function reset(): Promise<void> {
  await node.test.revert({ id: clean });
  clean = await node.test.snapshot();
  rmSync(record, { force: true });
  writeManifest();
}
/** The chain has the whole deploy, and the record says so. */
async function expectDeployed(at = record, on = node): Promise<void> {
  expect(await nonce(DEPLOYER, on)).toBe(12);
  const d = recorded(at);
  expect(d).toMatchObject(prediction);
  expect(new Set(Object.values(d.transactions)).size).toBe(12);
  for (const [i, hash] of Object.values(d.transactions).entries()) {
    const tx = await on.client.getTransaction({ hash });
    expect(tx.nonce).toBe(i);
    if (i === 0) expect(d.block).toBe(Number(tx.blockNumber));
  }
  const contracts = deployedContracts(
    prediction.addresses,
    deployValues(readManifest(path).manifest),
  );
  expect(await checkCode(on.client, contracts, prediction.addresses)).toEqual([]);
}

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "closari-deploy-"));
  path = join(folder, "manifest.json");
  record = join(folder, "8453.json");
  node = await startLocalBase(PORT);
  await makeSafes(node);
  writeManifest();
  manifest = readManifest(path).manifest;
  const main = predict(DEPLOYER, STAKER);
  prediction = { ...main, views: viewAddresses(main.addresses.stockViews, manifest) };
  await node.prepare(manifest, PRICE8);
  clean = await node.test.snapshot();
}, 2 * MINUTES);

afterAll(async () => {
  await node?.stop();
  rmSync(folder, { recursive: true, force: true });
});

test("the pinned code hashes are those of the recorded runtime code", () => {
  const { safe, b20Factory: _, ...single } = PINNED;
  for (const [name, { codeHash }] of Object.entries(single))
    expect(keccak256(REAL_CODE[name as keyof typeof REAL_CODE])).toBe(codeHash);
  const hash = (name: string) => keccak256(SAFE_CODE[name] as Hex);
  const all = (...names: string[]) => names.map(hash);
  expect(safe.proxyCodeHashes).toEqual(all("proxy130", "proxy141", "proxy150"));
  expect(safe.factories.codeHashes).toEqual(all("factory130", "factory141", "factory150"));
  expect(safe.implementations.codeHashes).toEqual(
    all("safe130", "safeL2_130", "safe141", "safeL2_141", "safe150", "safeL2_150"),
  );
  expect(safe.fallbackHandlers.codeHashes).toEqual(all("handler130", "handler141", "handler150"));
  expect(safe.l2Setups.codeHashes).toEqual(all("l2Setup141", "l2Setup150"));
});

test("the contracts link exactly the two libraries at nonces 0 and 1", () => {
  const from = deployValues(manifest);
  const names = deployedContracts(prediction.addresses, from).map(({ name }) => name);
  expect(linkedLibraries([...names, "ClsrStaking"])).toEqual(["MarketSettlement", "PriorMath"]);
});

describe("before anything is sent", () => {
  test(
    "a simulation passes and sends nothing",
    async () => {
      expect(await rehearse({})).toBeNull();
      expect(said()).toContain("simulated only: nothing was sent");
      // What can never be changed is there to compare before anything is sent (review of 2026-12-26).
      const { owner, guardian, treasury } = manifest.multisigs;
      for (const line of [
        `owner          ${owner.address}`,
        `guardian       ${guardian.address}`,
        `treasury       ${treasury.address}`,
        `depositor      ${treasury.address} (the treasury)`,
      ])
        expect(lines).toContain(line);
      expect(said()).toMatch(/manifest {7}sha256 [0-9a-f]{64}/);
      expect(await nonce()).toBe(0);
    },
    5 * MINUTES,
  );

  test(
    "the phrase is asked for on every chain with this id, anvil or not",
    async () => {
      const refuse = () => null;
      const send = run(node.rpc, ["--unlocked"], SEND, {}, refuse);
      await expect(send).rejects.toThrow("not confirmed: nothing was sent");
      await expect(live(SEND, undefined, {}, refuse)).rejects.toThrow("not confirmed");
      let question = "";
      const listen = (q: string) => {
        question = q;
        return "yes";
      };
      await expect(live(SEND, undefined, {}, listen)).rejects.toThrow("not confirmed");
      expect(question).toEndWith(`type: deploy to 8453 from ${DEPLOYER}`);
      expect(said()).toContain(`guardian       ${manifest.multisigs.guardian.address}`);
      expect(said()).toContain(`depositor      ${made.treasury} (the treasury)`);
      expect(said()).toContain("chain          Base (8453)");
      expect(said()).toContain(`NVDA           the token ${manifest.assets.NVDA?.token}`);
      expect(await nonce()).toBe(0);
    },
    5 * MINUTES,
  );

  test(
    "a live broadcast needs the committed prediction, a clean tree, CI's build and enough ETH",
    async () => {
      await expect(live(SEND, undefined, { predictions: [] })).rejects.toThrow("launch:predict");
      const changed = "M contracts/src/HousePool.sol";
      await expect(live(SEND, undefined, { changed })).rejects.toThrow("commit this");
      const ci = async () => "CI has not run on c0c0c0c";
      await expect(live(SEND, undefined, { ci })).rejects.toThrow("CI has not run");
      const hashes = committedHashes();
      const HousePool = { ...hashes.HousePool, creation: "0x00" } as never;
      const other = { codeHashes: { ...hashes, HousePool } };
      await expect(live(SEND, undefined, other)).rejects.toThrow("HousePool has other code");
      await expect(rehearse(SEND, node, other)).rejects.toThrow("HousePool has other code");
      const outside = async () => [{ item: "NVDA's token", problem: "it is another one" }];
      await expect(live({}, undefined, { outside })).rejects.toThrow(
        "NVDA's token: it is another one",
      );
      // Right before the phrase: forge's simulation cannot see that the tokens' factory is another one.
      const probe = async () => "NVDA: view: it fails with 0x";
      await expect(live(SEND, undefined, { probe })).rejects.toThrow(
        "does not go through on the chain as it is now: NVDA: view",
      );
      const views = { ...prediction.views, NVDA: HOLDER };
      const changedViews = { predictions: [{ ...prediction, views }] };
      await expect(live(SEND, undefined, changedViews)).rejects.toThrow(
        "other views of the stocks",
      );
      await node.test.setBalance({ address: DEPLOYER, value: 10n ** 15n });
      await expect(live(SEND)).rejects.toThrow("run dry");
      expect(await nonce()).toBe(0);
      await reset();
    },
    5 * MINUTES,
  );

  test("a rehearsal is not signed with a real account: the transactions would be valid on the live chain", async () => {
    for (const signer of [["--ledger"], ["--account", "deployer"], ["--private-key", keyOf(7)]])
      await expect(run(node.rpc, signer, SEND)).rejects.toThrow("use --unlocked");
    expect(await nonce()).toBe(0);
  });

  test(
    "a multisig whose maker could have kept a way in is refused, whatever its getters say",
    async () => {
      const { owner } = completeJson().multisigs;
      const rigged = await node.create("RiggedSafe");
      const { abi } = built("RiggedSafe");
      const hide = encodeFunctionData({ abi, functionName: "hide", args: [HOLDER] });
      const refused = async (address: Address, reason: string) => {
        writeManifest((raw) => {
          raw.multisigs.owner.address = address;
        });
        await expect(live({})).rejects.toThrow(`the owner multisig ${address}: ${reason}`);
        // The module is there, though the Safe's own list of modules is empty.
        const read = { address, abi: safeAbi } as const;
        const args = [HOLDER] as const;
        const isModule = { ...read, functionName: "isModuleEnabled", args } as const;
        expect(await node.client.readContract(isModule)).toBe(true);
        const [listed] = await node.client.readContract({
          ...read,
          functionName: "getModulesPaginated",
          args: [`0x${"0".repeat(39)}1`, 10n],
        });
        expect(listed).toEqual([]);
      };
      // Code of the maker's in an ordinary setup.
      await refused(
        await node.makeSafe(owner, { to: rigged, data: hide }),
        `its setup ran the code at ${rigged}`,
      );
      // The maker's own contract as the implementation, which then puts the genuine one in its place.
      await refused(await node.makeRiggedSafe(owner, rigged, HOLDER), "it was made with");
      // A Safe that no factory made.
      const bare = synthetic(0x5a) as Address;
      await node.test.setCode({ address: bare, bytecode: SAFE_CODE.proxy150 as Hex });
      writeManifest((raw) => {
        raw.multisigs.treasury.address = bare;
      });
      await expect(live({})).rejects.toThrow("no factory of Safe made it");
      expect(await nonce()).toBe(0);
      await reset();
    },
    5 * MINUTES,
  );

  test(
    "input.json of another manifest is refused by the script itself",
    async () => {
      const { addresses: a } = prediction;
      const libraries = { PriorMath: a.priorMath, MarketSettlement: a.marketSettlement };
      const other = {
        mode: "local",
        script: "DeployMainnet",
        sender: DEPLOYER,
        libraries,
        manifestHash: keccak256("0x01"),
        url: node.rpc,
      } as const;
      lines.length = 0;
      expect(await runScript(other, 0, null, (l) => lines.push(l))).toBe(false);
      expect(said()).toContain("StaleInput");
    },
    5 * MINUTES,
  );
});

describe("a broadcast that is cut off", () => {
  // Every number of transactions that can be on the chain when it stops, before the last one.
  for (let n = 0; n < 12; n++)
    test(
      `after ${n} transactions`,
      async () => {
        const upTo = (i: number) => (i < n ? "pass" : "refuse");
        const stopped = n === 0 ? "nothing was sent" : `${n} of 12 transactions`;
        await expect(live(SEND, upTo)).rejects.toThrow(stopped);
        expect(await nonce()).toBe(n);
        expect(existsSync(record)).toBe(false);
        if (n === 0) {
          await expect(live(GO_ON)).rejects.toThrow("nothing was sent yet");
          await live(SEND);
        } else {
          await expect(live(SEND)).rejects.toThrow("go on with --continue");
          expect(await nonce()).toBe(n);
          await live(GO_ON);
        }
        await expectDeployed();
        await reset();
      },
      5 * MINUTES,
    );

  test(
    "after the last answer was lost: everything is there, and --continue records it",
    async () => {
      const last = (i: number) => (i < 11 ? "pass" : i === 11 ? "lose" : "refuse");
      await live(SEND, last).catch(() => {});
      expect(await nonce()).toBe(12);
      await live({ goesOn: true });
      await expectDeployed();
      await reset();
    },
    5 * MINUTES,
  );

  test(
    "after an answer in the middle was lost",
    async () => {
      const lost = (i: number) => (i < 4 ? "pass" : i === 4 ? "lose" : "refuse");
      await expect(live(SEND, lost)).rejects.toThrow("5 of 12 transactions");
      await live(GO_ON);
      await expectDeployed();
      await reset();
    },
    5 * MINUTES,
  );

  test(
    "a transaction that failed uses the deployer up",
    async () => {
      await expect(live(SEND, (i) => (i < 2 ? "pass" : "refuse"))).rejects.toThrow("2 of 12");
      // The third one runs out of gas.
      const wallet = createWalletClient({ account: DEPLOYER, transport: http(node.rpc) });
      const hash = await wallet.sendTransaction({
        chain: null,
        data: "0x5b600056", // a loop without an end
        gas: 100_000n,
      });
      const receipt = await node.receiptOf(hash);
      expect(receipt.status).toBe("reverted");
      for (const flags of [SEND, GO_ON, {}]) {
        const again = live(flags);
        await expect(again).rejects.toThrow("transaction 2 (marketImpl) failed");
        await expect(live(flags)).rejects.toThrow("The staking deployer can stay");
      }
      expect(await nonce()).toBe(3);
      await reset();
    },
    5 * MINUTES,
  );

  test("a transaction that waits is waited for", async () => {
    await node.test.setAutomine(false);
    const wallet = createWalletClient({ account: DEPLOYER, transport: http(node.rpc) });
    await wallet.sendTransaction({ chain: null, to: HOLDER, gas: 21_000n });
    await expect(live(SEND)).rejects.toThrow("still waiting");
    await node.test.setAutomine(true);
    await reset();
  });
});

describe("an RPC of several nodes, one of them behind", () => {
  const behind = (code: () => Promise<unknown> | null): Other => {
    const { factory } = prediction.addresses;
    return (method, [first]) =>
      method === "eth_getCode" && String(first).toLowerCase() === factory.toLowerCase()
        ? code()
        : null;
  };

  test(
    "a good deploy is recorded once the node has caught up",
    async () => {
      let asked = 0;
      const error = () => Promise.reject(new Error("header not found"));
      const catchesUp = behind(() =>
        ++asked > 3 ? null : asked === 2 ? Promise.resolve("0x") : error(),
      );
      await live(SEND, undefined, {}, agrees, catchesUp);
      expect(asked).toBeGreaterThan(3);
      await expectDeployed();
      await reset();
    },
    5 * MINUTES,
  );

  test(
    "a good deploy is never called a failed one, however long the node is behind",
    async () => {
      const always = behind(() => Promise.resolve("0x"));
      const send = live(SEND, undefined, {}, agrees, always);
      await expect(send).rejects.toThrow(
        "does not show the result of transaction 11 (factory) yet",
      );
      expect(await nonce()).toBe(12);
      await live({ goesOn: true });
      await expectDeployed();
      await reset();
    },
    5 * MINUTES,
  );

  test("a node without past state is refused before anything is sent", async () => {
    const pruned: Other = (method, [, block]) =>
      method === "eth_getTransactionCount" && block === "0x0"
        ? Promise.reject(new Error("missing trie node"))
        : null;
    await expect(live(SEND, undefined, {}, agrees, pruned)).rejects.toThrow("archive node");
    expect(await nonce()).toBe(0);
  });
});

describe("saved values are never sent", () => {
  test(
    "a simulation, another manifest, a refused broadcast: the chain gets the new manifest or nothing",
    async () => {
      const { treasury } = manifest.multisigs;
      expect(await live({})).toBeNull(); // the old guardian is now in forge's record of the simulation
      writeManifest(withOtherGuardian);
      await node.setSafeNonce(treasury.address, 1);
      await expect(live(SEND)).rejects.toThrow("the simulation refused the deploy");
      expect(said()).toContain('MultisigUsed("treasury", 1)');
      await expect(live(GO_ON)).rejects.toThrow("nothing was sent yet");
      expect(await nonce()).toBe(0);
      await node.setSafeNonce(treasury.address, 0);
      await live(SEND);
      expect(await guardian()).toBe(OTHER_GUARDIAN.address);
      await expectDeployed();
      await reset();
    },
    5 * MINUTES,
  );

  test(
    "a manifest that changes in between is followed where it can be, and refused where the chain has the old values",
    async () => {
      // Three contracts know no guardian yet: the new one is taken.
      await expect(live(SEND, (i) => (i < 3 ? "pass" : "refuse"))).rejects.toThrow("3 of 12");
      writeManifest(withOtherGuardian);
      await live(GO_ON);
      expect(await guardian()).toBe(OTHER_GUARDIAN.address);
      await expectDeployed();
      await reset();

      // After six, the timelock has the old guardian.
      await expect(live(SEND, (i) => (i < 6 ? "pass" : "refuse"))).rejects.toThrow("6 of 12");
      writeManifest(withOtherGuardian);
      await expect(live(GO_ON)).rejects.toThrow(
        /timelockInitialize: .* other values than this build/,
      );
      expect(await nonce()).toBe(6);
      writeManifest();

      // Other code than this manifest gives, in a contract that is there already.
      const { calendar } = prediction.addresses;
      const code = (await node.client.getCode({ address: calendar })) as Hex;
      await node.test.setCode({ address: calendar, bytecode: `${code}00` });
      await expect(live(GO_ON)).rejects.toThrow("the chain and this manifest disagree");
      expect(await nonce()).toBe(6);
      await node.test.setCode({ address: calendar, bytecode: code });
      await live(GO_ON);
      await expectDeployed();
      await reset();
    },
    5 * MINUTES,
  );

  test(
    "a rehearsal on another node in between changes nothing",
    async () => {
      await expect(live(SEND, (i) => (i < 5 ? "pass" : "refuse"))).rejects.toThrow("5 of 12");
      const other = await startLocalBase(OTHER_PORT);
      try {
        await makeSafes(other);
        await other.prepare(manifest, PRICE8);
        writeManifest(withOtherGuardian);
        expect(await rehearse(SEND, other)).toBe(LOCAL_DEPLOYED_PATH);
        await expectDeployed(LOCAL_DEPLOYED_PATH, other);
        expect(await nonce()).toBe(5);
        writeManifest();
        expect(await live(GO_ON)).toBe(record);
        await expectDeployed();
        expect(await guardian()).toBe(manifest.multisigs.guardian.address);
        expect(await nonce(DEPLOYER, other)).toBe(12);
      } finally {
        await other.stop();
      }
      await reset();
    },
    5 * MINUTES,
  );
});

describe("after the deploy", () => {
  test(
    "the record is written once, and never over another one",
    async () => {
      await live(SEND);
      await expectDeployed();
      const written = readFileSync(record, "utf8");
      expect(recorded().manifestHash).toBe(readManifest(path).hash);
      expect(recorded().staking).toBeNull();
      const { owner, guardian, treasury } = readManifest(path).manifest.multisigs;
      expect(recorded().multisigs).toEqual({
        ...{ owner: owner.address, guardian: guardian.address, treasury: treasury.address },
      });
      for (const version of Object.values(recorded().safeVersions))
        expect(SAFE_VERSIONS).toContain(version);
      await expect(live(SEND)).rejects.toThrow("12 of 12 transactions");
      await live({ goesOn: true });
      expect(said()).toContain("recorded already");
      expect(readFileSync(record, "utf8")).toBe(written);
      const older = { ...recorded(), ...predict(HOLDER, STAKER) };
      writeFileSync(record, JSON.stringify(older));
      await expect(live({ goesOn: true })).rejects.toThrow("the record of another deploy");
      writeFileSync(record, written);
    },
    5 * MINUTES,
  );

  test(
    "each stock gets its view, once: a stop in between loses nothing, and the hub gives the predicted addresses",
    async () => {
      const values = Object.entries(manifest.assets).map(([ticker, { token }]) => ({
        ...{ token, symbol: `${ticker}c`, uiMultiplier: 10n ** 18n },
        ...{ newUIMultiplier: 10n ** 18n, effectiveAt: 0n },
      }));
      writeFileSync(LOCAL_DEPLOYED_PATH, readFileSync(record));
      const views = (rpc: string, broadcast = true, ask = agrees, signer = ["--unlocked"]) => {
        lines.length = 0;
        process.env[manifest.chain.rpcEnv] = rpc;
        const io = { print: (l: string) => lines.push(l), ask };
        return makeViews({ manifest: path, broadcast, signer }, io, { tries: 2, waitMs: 50 });
      };
      const sentBefore = await nonce();
      // Without a mock the token does not answer, and nothing is sent.
      await expect(views(node.rpc)).rejects.toThrow("the chain refuses a view for NVDA");
      await node.mockStocks(values);
      expect(await views(node.rpc, false)).toBe(false);
      const stocks = Object.keys(manifest.assets);
      expect(said()).toContain(`${stocks.length} missing. Nothing was sent`);
      await expect(views(node.rpc, true, agrees, ["--ledger"])).rejects.toThrow("use --unlocked");
      let question = "";
      const refuse = (q: string) => {
        question = q;
        return null;
      };
      await expect(views(node.rpc, true, refuse as never)).rejects.toThrow("not confirmed");
      expect(question).toEndWith(
        `type: rehearse: make the views of ${stocks.join(", ")} on 8453 from ${DEPLOYER}`,
      );
      expect(await nonce()).toBe(sentBefore);

      const wire = cutAfter(node.rpc, 1);
      await expect(views(wire.rpc)).rejects.toThrow(`the view of ${stocks[1]} is not there`);
      wire.stop();
      expect(await nonce()).toBe(sentBefore + 1);
      expect(await views(node.rpc)).toBe(true);
      expect(await nonce()).toBe(sentBefore + stocks.length);
      for (const [ticker, view] of Object.entries(prediction.views ?? {}))
        expect(said()).toContain(`${ticker.padEnd(15)} ${view} answers for the token`);
      // Once more: nothing to send, and nobody is asked.
      expect(await views(node.rpc, true, refuse as never)).toBe(true);
      expect(await nonce()).toBe(sentBefore + stocks.length);
      process.env[manifest.chain.rpcEnv] = node.rpc;
    },
    5 * MINUTES,
  );

  test("one changed byte on the chain is found and named", async () => {
    const { addresses } = prediction;
    const from = deployValues(manifest);
    const contracts = deployedContracts(addresses, from);
    const code = (await node.client.getCode({ address: addresses.pool })) as Hex;
    const at = 5_000;
    const byte = code.slice(2 + 2 * at, 4 + 2 * at);
    const other = byte === "00" ? "01" : "00";
    const bytecode = `${code.slice(0, 2 + 2 * at)}${other}${code.slice(4 + 2 * at)}` as Hex;
    await node.test.setCode({ address: addresses.pool, bytecode });
    const [found, ...more] = await checkCode(node.client, contracts, addresses);
    await node.test.setCode({ address: addresses.pool, bytecode: code });
    expect(more).toEqual([]);
    expect(found?.contract).toBe("HousePool");
    expect(found?.what).toBe(`code at offset ${at}`);
    expect(found?.expected.slice(0, 4)).toBe(`0x${byte}`);
    expect(found?.actual.slice(0, 4)).toBe(`0x${other}`);
    const wrong = deployedContracts(addresses, { ...from, guardian: HOLDER });
    const [differs] = await checkCode(node.client, wrong, addresses);
    expect(differs?.contract).toBe("MarketFactory");
    expect(differs?.what).toContain("the immutable guardian");
  });

  test(
    "PostDeploy passes on it",
    () => {
      // The record of the live run, where forge may read it.
      writeFileSync(LOCAL_DEPLOYED_PATH, readFileSync(record));
      const p = Bun.spawnSync(
        ["forge", "test", "--match-path", "test/fork/PostDeploy.t.sol", "-vv"],
        {
          cwd: CONTRACTS_DIR,
          env: {
            ...process.env,
            RPC_8453: node.rpc,
            DEPLOYMENT_FILE: "deployments/local/8453.json",
            REQUIRE_DEPLOYMENT: "true",
          },
        },
      );
      // The reserved staking address is empty.
      expect(p.stdout.toString()).toContain("9 passed; 0 failed; 1 skipped");
      expect(p.exitCode).toBe(0);
    },
    5 * MINUTES,
  );
});

describe("staking", () => {
  let token: Address;
  const STAKING = { staking: true } as const;

  test("waits for $CLSR", async () => {
    await expect(live(STAKING)).rejects.toThrow("$CLSR is not launched yet");
  });

  test(
    "takes the token of the manifest as it is now, not that of an earlier simulation",
    async () => {
      const wrong = await node.create("ClsrToken", [10n ** 27n, HOLDER]);
      token = await node.create("ClsrToken", [10n ** 27n, HOLDER]);
      writeManifest(withToken(wrong));
      expect(await live(STAKING)).toBeNull();
      writeManifest(withToken(token));
      const refused = live({ ...STAKING, ...SEND }, () => "refuse");
      await expect(refused).rejects.toThrow("nothing was sent");
      await expect(live({ ...STAKING, ...GO_ON })).rejects.toThrow("nothing was sent yet");

      let question = "";
      const listen = (q: string) => {
        question = q;
        return agrees(q);
      };
      const before = recorded();
      await live({ ...STAKING, ...SEND }, undefined, {}, listen);
      expect(question).toContain(token); // a copy of the token has the same symbol
      const { staking, ...main } = recorded();
      expect(main as unknown).toEqual({ ...before, staking: undefined } as unknown);
      expect(staking?.token.toLowerCase()).toBe(token.toLowerCase());
    },
    5 * MINUTES,
  );

  test("has the code hash that the services will ask for", async () => {
    const { addresses } = prediction;
    // The build of `forge build` and the linked one that was sent give the same hash.
    const hash = stakingCodeHash(token, addresses.timelock);
    expect(recorded().staking?.codeHash).toBe(hash);
    const code = await node.client.getCode({ address: addresses.staking });
    expect(keccak256(code as Hex)).toBe(hash);
    expect(stakingCodeHash(HOLDER, addresses.timelock)).not.toBe(hash);
    const contract = stakingContract(addresses.staking, token, addresses.timelock);
    expect(await checkCode(node.client, [contract], addresses)).toEqual([]);
  });

  test(
    "--continue checks it again; a record without it gets it back",
    async () => {
      const { staking } = recorded();
      await live({ ...STAKING, goesOn: true });
      expect(said()).toContain("recorded already");
      writeFileSync(record, JSON.stringify({ ...recorded(), staking: null }));
      await live({ ...STAKING, goesOn: true });
      expect(recorded().staking).toEqual(staking as never);
      // The main deploy, looked at once more, keeps it.
      await live({ goesOn: true });
      expect(recorded().staking).toEqual(staking as never);
      rmSync(record);
      await expect(live({ ...STAKING, goesOn: true })).rejects.toThrow("comes before");
    },
    5 * MINUTES,
  );

  test(
    "an address that another transaction used up is lost, and it says so",
    async () => {
      await reset();
      await live(SEND);
      token = await node.create("ClsrToken", [10n ** 27n, HOLDER]);
      writeManifest(withToken(token));
      const wallet = createWalletClient({ account: STAKER, transport: http(node.rpc) });
      const hash = await wallet.sendTransaction({ chain: null, to: HOLDER, gas: 21_000n });
      await node.receiptOf(hash);
      for (const flags of [SEND, GO_ON])
        await expect(live({ ...STAKING, ...flags })).rejects.toThrow(
          /made no contract, .* is lost for good/,
        );
    },
    5 * MINUTES,
  );
});

test("the record of the real deploy was not touched", () => {
  expect(realRecord()).toBe(recordBefore);
});
