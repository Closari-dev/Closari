// The deploy tools without a chain. scripts/test/e2e/deploy.test.ts runs them against a node.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, keccak256, pad, stringToHex, zeroAddress } from "viem";
import scanned from "../../contracts/deployments/4663-assets.json";
import { type Contract, checkCode, compareCode, deployedContracts, expectedCode } from "./code.ts";
import {
  checkFunds,
  confirm,
  confirmation,
  deploy,
  isAnvil,
  linkedProblems,
  liveProblem,
  type Options,
  parseArgs,
} from "./deploy.ts";
import {
  broadcastFolder,
  buildFolder,
  cleanEnvironment,
  copyLines,
  environmentProblem,
} from "./forge.ts";
import { type Artifact, codeHashes, hashProblems, linkedCreation } from "./hashes.ts";
import { type CompleteManifest, launchInput, PINNED, readManifest } from "./input.ts";
import { predict, STEPS, samePrediction } from "./predict.ts";
import {
  type DeployStep,
  findTransactions,
  mainSteps,
  nextAction,
  readProgress,
} from "./progress.ts";
import { completeJson, type RawManifest, synthetic, syntheticManifest } from "./testing.ts";

const address = (byte: number) => synthetic(byte) as Address;
const DEPLOYER = address(0x11);
const STAKER = address(0x12);
const TOKEN = address(0x99);
const HOLDER = address(0x71);
const PREDICTED = predict(DEPLOYER, STAKER);

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "closari-launch-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));
function manifestFile(name: string, change: (raw: RawManifest) => void = () => {}): string {
  const raw = completeJson();
  change(raw);
  const path = join(folder, name);
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

describe("predict", () => {
  test("gives the addresses that DeployMainnet expects", () => {
    // The same two accounts and the same hash as test_predict_knownAddresses in contracts/test/DeployMainnet.t.sol.
    const { staking, ...created } = PREDICTED.addresses;
    const all = [...Object.values(created), staking].join("");
    expect(keccak256(stringToHex(all))).toBe(
      "0xfde9ac4180f3a54a9de221305c580b7a44a14fa803432498be55b7f9f2e7c6fa",
    );
  });

  test("compares by value", () => {
    const other = JSON.parse(JSON.stringify(PREDICTED).toLowerCase().replace("chainid", "chainId"));
    const again = {
      ...other,
      stakingDeployer: other.stakingdeployer,
      addresses: Object.fromEntries(Object.entries(PREDICTED.addresses).reverse()),
    };
    expect(samePrediction(again, PREDICTED)).toBe(true);
    expect(samePrediction(predict(STAKER, DEPLOYER), PREDICTED)).toBe(false);
    expect(samePrediction(predict(DEPLOYER, DEPLOYER), PREDICTED)).toBe(false);
    expect(samePrediction({ ...PREDICTED, stakingDeployer: DEPLOYER }, PREDICTED)).toBe(false);
    expect(samePrediction({ ...PREDICTED, deployer: STAKER }, PREDICTED)).toBe(false);
  });
});

describe("input.json", () => {
  const m = syntheticManifest() as CompleteManifest;

  test("holds the manifest's hash, and one list per asset field", () => {
    const input = launchInput(m, "0xab");
    expect(input.manifestHash).toBe("0xab");
    const tickers = Object.keys(m.assets);
    expect(input.assets.tickers).toEqual(tickers);
    expect(input.assets.tokens).toEqual(tickers.map((t) => m.assets[t]?.token as Address));
    expect(input.assets.clFeeds).toEqual(tickers.map((t) => m.assets[t]?.clFeed as Address));
    expect(input.pinned).toEqual(PINNED);
  });

  test("has as many multisigs as the manifest, and zeros for a token that is not launched", () => {
    expect(launchInput(m, "0xab").multisigRoles).toEqual(["owner", "guardian", "treasury"]);
    expect(launchInput(m, "0xab").clsr.token).toBe(zeroAddress);
    const seed = { address: address(0x24), owners: [address(0x61), address(0x62)], threshold: 2 };
    const more = launchInput({ ...m, multisigs: { ...m.multisigs, seed } }, "0xab");
    expect(more.multisigRoles).toEqual(["owner", "guardian", "treasury", "seed"]);
    expect(more.multisigs.seed).toEqual(seed);
  });

  test("the hash is that of the file, and an incomplete manifest is refused", () => {
    const path = manifestFile("complete.json");
    const sha = createHash("sha256").update(readFileSync(path)).digest("hex");
    expect(readManifest(path).hash).toBe(`0x${sha}`);
    const open = manifestFile("open.json", (raw) => {
      raw.deployer = "REPLACE";
    });
    expect(() => readManifest(open)).toThrow("deployer: not filled in");
  });
});

describe("the command line", () => {
  test("simulates unless told to send", () => {
    expect(parseArgs([])).toMatchObject({ broadcast: false, staking: false, signer: [] });
    expect(parseArgs(["--broadcast", "--ledger", "--hd-path", "m/44'/60'/0'/0/3"])).toMatchObject({
      broadcast: true,
      signer: ["--ledger", "--mnemonic-derivation-paths", "m/44'/60'/0'/0/3"],
    });
    expect(parseArgs(["--broadcast", "--continue", "--account", "deployer"])).toMatchObject({
      goesOn: true,
      signer: ["--account", "deployer"],
    });
  });

  test("refuses what it does not know, and never repeats a value", () => {
    const key = `0x${"ab".repeat(32)}`;
    expect(parseArgs(["--private-key", key])).toContain("--private-key");
    expect(parseArgs([key])).toContain("(hidden)");
    expect(parseArgs([key])).not.toContain("abab");
    expect(parseArgs(["--broadcast"])).toContain("needs one signer");
    expect(parseArgs(["--broadcast", "--ledger", "--trezor"])).toContain("needs one signer");
    expect(parseArgs(["--ledger"])).toContain("goes with --broadcast");
    // Forge's own --resume sends saved transactions without any check: it is not passed on.
    expect(parseArgs(["--broadcast", "--resume", "--ledger"])).toContain("unknown argument");
    expect(parseArgs(["--broadcast", "--account"])).toContain("needs a value");
    expect(parseArgs(["--manifest", "--staking"])).toContain("needs a value");
  });
});

describe("a broadcast to the live chain", () => {
  const repository = { prediction: PREDICTED, changed: "" };
  const problem = (change: object, signer = ["--ledger"]) =>
    liveProblem(signer, PREDICTED, { ...repository, ...change });

  test("needs a reviewed prediction and a commit", () => {
    expect(problem({})).toBeNull();
    expect(problem({}, ["--unlocked"])).toContain("local anvil node");
    expect(problem({ prediction: null })).toContain("launch:predict");
    expect(problem({ prediction: predict(STAKER, DEPLOYER) })).toContain("other deployers");
    const changed = "M packages/core/src/index.ts";
    expect(problem({ changed })).toContain(changed);
    // The staking deploy may follow before the record of the main one is committed.
    expect(problem({ changed: "?? contracts/deployments/4663.json" })).toBeNull();
    const predicted = "?? contracts/deployments/4663.predicted.json";
    expect(problem({ changed: predicted })).toContain("commit this");
  });

  test("needs the phrase, typed in full; it names what is sent", () => {
    const run = { local: false, sender: DEPLOYER, token: null, sent: 0 };
    const phrases = [
      confirmation(run),
      confirmation({ ...run, local: true }),
      confirmation({ ...run, sent: 4 }),
      confirmation({ ...run, sender: STAKER }),
      confirmation({ ...run, sender: STAKER, token: TOKEN }),
      confirmation({ ...run, sender: STAKER, token: HOLDER }),
    ];
    expect(new Set(phrases).size).toBe(phrases.length);
    expect(phrases[4]).toContain(TOKEN);
    const [phrase = ""] = phrases;
    const asked: string[] = [];
    const answer = (text: string | null) => (question: string) => {
      asked.push(question);
      return text;
    };
    expect(() => confirm(phrase, answer(phrase))).not.toThrow();
    expect(asked[0]).toContain(phrase);
    for (const wrong of [null, "", "y", "yes", phrase.slice(0, -1), ...phrases.slice(1)])
      expect(() => confirm(phrase, answer(wrong))).toThrow("nothing was sent");
  });

  test("needs twice the gas of the simulation", async () => {
    const client = (balance: bigint) =>
      ({ getGasPrice: async () => 5n, getBalance: async () => balance }) as never;
    await checkFunds(client(1_000n), DEPLOYER, 100n);
    await expect(checkFunds(client(999n), DEPLOYER, 100n)).rejects.toThrow("run dry");
  });
});

describe("forge", () => {
  test("builds with the settings of foundry.toml alone", () => {
    expect(environmentProblem({ PATH: "x", RPC_4663: "x" }, false)).toBeNull();
    expect(environmentProblem({ FOUNDRY_OPTIMIZER_RUNS: "1" }, false)).toContain("FOUNDRY_OPT");
    // Windows does not tell the cases apart.
    expect(environmentProblem({ foundry_profile: "x" }, false)).toContain("foundry_profile");
    expect(environmentProblem({ foundry_profile: "x", DAPP_SRC: "x" }, false)).toContain(
      "DAPP_SRC",
    );
    expect(environmentProblem({}, true)).toContain("contracts/.env");
    const env = { Path: "p", HOME: "h", ETH_RPC_URL: "u", PRIVATE_KEY: "k", TEMP: undefined };
    expect(cleanEnvironment(env)).toEqual({ Path: "p", HOME: "h" });
  });

  test("keeps rehearsals and live runs apart", () => {
    const folders = (["live", "local"] as const).flatMap((mode) => [
      buildFolder(mode, "plain"),
      buildFolder(mode, "linked"),
      broadcastFolder(mode),
    ]);
    expect(new Set(folders).size).toBe(6);
    for (const f of folders) expect(folders.filter((g) => g.startsWith(f))).toEqual([f]);
  });
});

describe("the build", () => {
  const PLACE = `__$${"0".repeat(34)}$__`;
  const links = { "src/lib/PriorMath.sol": { PriorMath: [{ start: 1, length: 20 }] } };
  const write = (out: string, name: string, object: string, linkReferences = links) =>
    Bun.write(
      join(folder, out, `${name}.sol/${name}.json`),
      JSON.stringify({
        bytecode: { object: `0x${object}`, linkReferences },
        deployedBytecode: { object: `0x${object}`, linkReferences },
      }),
    );
  const LIBRARY = address(0xa1);
  const libraries = { PriorMath: LIBRARY, MarketSettlement: TOKEN };

  test("is compared with the committed hashes, creation and runtime, name by name", async () => {
    await write("build", "HousePool", "6001");
    await write("build", "FeeRouter", "6002");
    const names = ["HousePool", "FeeRouter"];
    const hashes = codeHashes(join(folder, "build"), names);
    expect(hashProblems(hashes, hashes)).toEqual([]);
    const { HousePool, FeeRouter } = hashes as Record<string, { creation: Hex; runtime: Hex }>;
    const other = { ...HousePool, runtime: "0x00" } as never;
    expect(hashProblems({ HousePool: other, FeeRouter } as never, hashes)).toEqual([
      "HousePool has other code",
    ]);
    const creation = { ...HousePool, creation: "0x00" } as never;
    expect(hashProblems(hashes, { HousePool: creation, FeeRouter } as never)).toHaveLength(1);
    expect(hashProblems({ FeeRouter } as never, hashes)).toEqual(["HousePool is not in the build"]);
    expect(hashProblems(hashes, { FeeRouter } as never)[0]).toContain("is not in contracts/");
  });

  test("is what forge sends, with the libraries' addresses filled in and nothing else", async () => {
    await write("plain", "HousePool", `60${PLACE}00`);
    await write("linked", "HousePool", `60${LIBRARY.slice(2)}00`, {} as never);
    const check = () =>
      linkedProblems(["HousePool"], libraries, join(folder, "plain"), join(folder, "linked"));
    expect(check()).toEqual([]);
    await write("linked", "HousePool", `60${LIBRARY.slice(2)}01`, {} as never);
    expect(check()).toEqual(["HousePool"]);
    await write("linked", "HousePool", `60${TOKEN.slice(2)}00`, {} as never);
    expect(check()).toEqual(["HousePool"]);
    const strange = { bytecode: { object: PLACE, linkReferences: { x: { Other: [] } } } };
    expect(linkedCreation(strange as never, libraries)).toBe(PLACE);
    const unknown = { x: { Other: [{ start: 0, length: 20 }] } };
    const artifact = { bytecode: { object: PLACE, linkReferences: unknown } } as never;
    expect(() => linkedCreation(artifact, libraries)).toThrow("the library Other");
  });
});

test("only a node that describes itself is anvil", async () => {
  const node = (answer: () => unknown) => ({ request: async () => answer() }) as never;
  expect(await isAnvil(node(() => ({ hardFork: "prague" })))).toBe(true);
  for (const other of [null, "0x", {}, []]) expect(await isAnvil(node(() => other))).toBe(false);
  const refuses = () => {
    throw new Error("method not found");
  };
  expect(await isAnvil(node(refuses))).toBe(false);
});

describe("deploy", () => {
  const run = (path: string, ...args: string[]) =>
    deploy(parseArgs(["--manifest", path, ...args]) as Options, {
      print: () => {},
      ask: () => null,
    });

  test("refuses an RPC of another chain, or none", async () => {
    const path = manifestFile("rpc.json", (raw) => {
      raw.chain.rpcEnv = "RPC_OF_THIS_TEST";
    });
    await expect(run(path)).rejects.toThrow("RPC_OF_THIS_TEST is not set");
    process.env.FOUNDRY_OF_THIS_TEST = "x";
    await expect(run(path)).rejects.toThrow("unset FOUNDRY_OF_THIS_TEST");
    delete process.env.FOUNDRY_OF_THIS_TEST;
    const other = Bun.serve({
      port: 0,
      fetch: async (r) => Response.json({ jsonrpc: "2.0", id: (await r.json()).id, result: "0x1" }),
    });
    process.env.RPC_OF_THIS_TEST = `http://127.0.0.1:${other.port}`;
    try {
      await expect(run(path)).rejects.toThrow("the RPC is of chain 1, not 4663");
      await expect(run(path, "--staking")).rejects.toThrow("not launched yet");
    } finally {
      delete process.env.RPC_OF_THIS_TEST;
      await other.stop(true);
    }
  });

  test("prints forge's lines without the RPC URL", async () => {
    const url = "https://rpc.example.org/v2/notakey";
    const seen: string[] = [];
    const text = [`a ${url} b`, "host rpc.example.org/v2/notakey", "path /v2/notakey", "end"];
    const bytes = new TextEncoder().encode(text.join("\n"));
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        // Cut inside the URL: a chunk is not a line.
        c.enqueue(bytes.slice(0, 20));
        c.enqueue(bytes.slice(20));
        c.close();
      },
    });
    await copyLines(stream, url, (line) => seen.push(line));
    expect(seen).toEqual(["a <rpc> b", "host <rpc>", "path <rpc>", "end"]);
  });
});

describe("how far a deploy has come", () => {
  const steps = mainSteps(PREDICTED.addresses, { deployer: DEPLOYER, guardian: address(0x22) });
  type Chain = { latest: number; pending?: number; without?: number[]; delay?: bigint };
  const at = ({ latest, pending = latest, without = [], delay = 0n }: Chain) => {
    const missing = without.map((i) => steps[i]?.creates?.at);
    return readProgress(
      {
        getTransactionCount: async ({ blockTag }: { blockTag: string }) =>
          blockTag === "pending" ? pending : latest,
        getCode: async ({ address: a }: { address: Address }) =>
          missing.includes(a) ? undefined : "0x60",
        readContract: async () => delay,
      } as never,
      DEPLOYER,
      steps,
    );
  };
  const main = { goesOn: false, staking: false };

  test("is read from the chain", async () => {
    expect(steps.map(({ key }) => key)).toEqual([...STEPS]);
    expect(steps.map(({ creates }) => creates === null)).toEqual(STEPS.map((_, i) => i === 4));
    expect(await at({ latest: 0 })).toEqual({ state: "sent", steps: 0 });
    expect(await at({ latest: 7 })).toEqual({ state: "sent", steps: 7 });
    expect(await at({ latest: 11 })).toEqual({ state: "sent", steps: 11 });
    expect(await at({ latest: 13 })).toEqual({ state: "sent", steps: 11 }); // it sent its ETH on
    expect(await at({ latest: 3, pending: 4 })).toEqual({ state: "pending" });
    expect(await at({ latest: 7, without: [6] })).toEqual({ state: "failed", step: 6 });
    expect(await at({ latest: 7, without: [7] })).toEqual({ state: "sent", steps: 7 });
    expect(await at({ latest: 5, delay: 2n ** 256n - 1n })).toEqual({ state: "failed", step: 4 });
    expect(await at({ latest: 4, delay: 2n ** 256n - 1n })).toEqual({ state: "sent", steps: 4 });
  });

  test("says what to do", () => {
    const next = (progress: Parameters<typeof nextAction>[0], run = main) =>
      nextAction(progress, steps, run);
    const goesOn = { ...main, goesOn: true };
    expect(next({ state: "sent", steps: 0 })).toBeNull();
    expect(next({ state: "sent", steps: 0 }, goesOn)).toContain("nothing was sent yet");
    expect(next({ state: "sent", steps: 3 })).toContain("3 of 11");
    expect(next({ state: "sent", steps: 3 }, goesOn)).toBeNull();
    expect(next({ state: "sent", steps: 11 }, goesOn)).toBeNull();
    expect(next({ state: "pending" }, goesOn)).toContain("still waiting");
    const failed = next({ state: "failed", step: 2 }, goesOn);
    expect(failed).toContain("transaction 2 (marketImpl) failed");
    expect(failed).toContain("a new account as the deployer");
    expect(failed).toContain("The staking deployer can stay");
    const lost = next({ state: "failed", step: 0 }, { goesOn: true, staking: true });
    expect(lost).toContain("lost for good");
  });
});

describe("the transactions of a deploy", () => {
  const { addresses } = PREDICTED;
  const [opening, , , , initialize] = mainSteps(addresses, {
    deployer: DEPLOYER,
    guardian: address(0x22),
  });
  const steps = [opening, initialize] as DeployStep[];
  type Tx = { from: Address; nonce: number; to: Address | null; made: Address | null; ok: boolean };
  const good: Tx[] = [
    { from: DEPLOYER, nonce: 0, to: null, made: addresses.priorMath, ok: true },
    { from: DEPLOYER, nonce: 1, to: addresses.timelock, made: null, ok: true },
  ];
  /** Blocks 0 to `head`; the transactions are in the given blocks, next to one of somebody else. */
  const find = (txs: Tx[], blocks: number[], head = 5_000) => {
    const other = { hash: "0xff", from: STAKER, nonce: 0 };
    const client = {
      getBlockNumber: async () => BigInt(head),
      getTransactionCount: async ({ blockNumber }: { blockNumber: bigint }) =>
        blocks.filter((b) => BigInt(b) <= blockNumber).length,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
        transactions: [
          other,
          ...txs.flatMap((t, i) =>
            blocks[i] === Number(blockNumber) ? [{ ...t, hash: `0x${i}` }] : [],
          ),
        ],
      }),
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({
        status: txs[Number(hash)]?.ok ? "success" : "reverted",
        contractAddress: txs[Number(hash)]?.made,
      }),
    };
    return findTransactions(client as never, DEPLOYER, steps);
  };
  const changed = (i: number, change: Partial<Tx>) =>
    good.map((t, k) => (k === i ? { ...t, ...change } : t));

  test("are found by the account's nonce, wherever they are", async () => {
    for (const blocks of [
      [4_000, 4_001],
      [4_000, 4_000],
      [1, 5_000],
      [4_999, 5_000],
    ])
      expect((await find(good, blocks)).map(({ block }) => block)).toEqual(blocks);
    expect((await find(good, [10, 12])).map(({ hash }) => hash)).toEqual(["0x0", "0x1"]);
    await expect(find(good.slice(0, 1), [10])).rejects.toThrow("--continue");
  });

  test("are refused when anything differs from the prediction", async () => {
    const blocks = [10, 12];
    const { pool } = addresses;
    await expect(find(changed(0, { made: pool }), blocks)).rejects.toThrow("was predicted");
    await expect(find(changed(0, { made: null }), blocks)).rejects.toThrow("was predicted");
    await expect(find(changed(1, { ok: false }), blocks)).rejects.toThrow("failed");
    await expect(find(changed(1, { to: pool }), blocks)).rejects.toThrow("went to");
    await expect(find(changed(1, { from: STAKER }), blocks)).rejects.toThrow("no transaction");
    await expect(find(changed(1, { nonce: 9 }), blocks)).rejects.toThrow("no transaction");
  });
});

describe("the code of a contract", () => {
  const libraries = { PriorMath: address(0xa1), MarketSettlement: address(0xb2) };
  const word = (v: Hex) => pad(v, { size: 32 }).slice(2);
  /** 2 bytes, a library's address, 1 byte, a word for each of two immutables, 1 byte. */
  type Runtime = Pick<Artifact, "deployedBytecode">;
  const artifact = (over: Partial<Artifact["deployedBytecode"]> = {}): Runtime => ({
    deployedBytecode: {
      object: `0x6001__$${"0".repeat(34)}$__02${"00".repeat(64)}03`,
      linkReferences: { "src/lib/PriorMath.sol": { PriorMath: [{ start: 2, length: 20 }] } },
      immutableReferences: {
        "100": [{ start: 55, length: 32 }],
        "99": [{ start: 23, length: 32 }],
      },
      ...over,
    },
  });
  const contract: Contract = {
    name: "Example",
    at: address(0xc3),
    immutables: [
      { name: "owner", value: DEPLOYER, getter: true },
      { name: "token", value: TOKEN, getter: true },
    ],
  };
  const code = `0x6001${"a1".repeat(20)}02${word(DEPLOYER)}${word(TOKEN)}03` as Hex;

  test("has the library and the immutables filled in, in the order of their declaration", () => {
    expect(expectedCode(contract, artifact(), libraries).code).toBe(code);
  });

  test("of a library starts with its own address", () => {
    const object = `0x73${"00".repeat(20)}301460`;
    const library = artifact({ object, linkReferences: {}, immutableReferences: {} });
    const found = expectedCode({ ...contract, immutables: [] }, library, libraries);
    expect(found.code).toBe(`0x73${"c3".repeat(20)}301460`);
  });

  test("cannot be made from an artefact that this file does not know", () => {
    const other = { "src/lib/Other.sol": { Other: [{ start: 2, length: 20 }] } };
    expect(() => expectedCode(contract, artifact({ linkReferences: other }), libraries)).toThrow(
      "another library, Other",
    );
    expect(() => expectedCode(contract, artifact({ linkReferences: {} }), libraries)).toThrow(
      "not wholly linked",
    );
    const one = { "99": [{ start: 23, length: 32 }] };
    expect(() => expectedCode(contract, artifact({ immutableReferences: one }), libraries)).toThrow(
      "1 immutables in this build",
    );
  });

  test("is compared to the byte, with the offset and both values", () => {
    const expected = expectedCode(contract, artifact(), libraries);
    expect(compareCode("Example", expected, code)).toBeNull();
    expect(
      compareCode("Example", expected, code.toUpperCase().replace("0X", "0x") as Hex),
    ).toBeNull();
    const last = compareCode("Example", expected, `${code.slice(0, -2)}04` as Hex);
    expect(last).toEqual({
      contract: "Example",
      what: "code at offset 87",
      expected: "0x03",
      actual: "0x04",
    });
    const token = compareCode("Example", expected, code.replaceAll("99", "98") as Hex);
    expect(token?.what).toBe("code at offset 55 (the immutable token)");
    expect(token?.expected).toBe(`0x${word(TOKEN)}`);
    expect(token?.actual).toBe(`0x${word(address(0x98))}`);
    expect(compareCode("Example", expected, `${code}00`)?.what).toContain(
      "it has 89 bytes, not 88",
    );
    expect(compareCode("Example", expected, "0x")?.what).toContain("it has 0 bytes");
  });

  test("is read from the chain, and so is each getter", async () => {
    const contracts = deployedContracts(PREDICTED.addresses, {
      deployer: DEPLOYER,
      guardian: address(0x22),
    });
    const calendar = contracts.filter(({ name }) => name === "ExchangeCalendar");
    const out = join(folder, "out");
    const two = { "7": [{ start: 0, length: 32 }], "8": [{ start: 32, length: 32 }] };
    const built = artifact({
      object: `0x${"00".repeat(64)}`,
      linkReferences: {},
      immutableReferences: two,
    });
    await Bun.write(join(out, "ExchangeCalendar.sol/ExchangeCalendar.json"), JSON.stringify(built));
    const { timelock, factory } = PREDICTED.addresses;
    const onChain = `0x${word(timelock)}${word(factory)}`.toLowerCase();
    const client = (says: Record<string, Address>) =>
      ({
        getCode: async () => onChain,
        readContract: async ({ functionName }: { functionName: string }) =>
          `0x${word(says[functionName] as Address)}`,
      }) as never;
    const check = (says: Record<string, Address>) =>
      checkCode(client(says), calendar, PREDICTED.addresses, out);
    expect(await check({ timelock, factory })).toEqual([]);
    expect(await check({ timelock, factory: TOKEN })).toMatchObject([
      { contract: "ExchangeCalendar", what: "factory()", actual: `0x${word(TOKEN)}` },
    ]);
  });
});

test("the pinned beacon is the one that the token scan found", () => {
  expect(PINNED.beacon.address.toLowerCase()).toBe(scanned.beacon);
});

test("the steps are the eleven transactions of the design", () => {
  expect(STEPS).toHaveLength(11);
  expect(STEPS[4]).toBe("timelockInitialize");
});
