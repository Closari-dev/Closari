// The deploy tools without a chain. scripts/test/e2e/deploy.test.ts runs them against a node.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chain as core } from "@closari/core";
import {
  type Address,
  encodeAbiParameters,
  type Hex,
  keccak256,
  pad,
  stringToHex,
  TransactionReceiptNotFoundError,
  toEventSelector,
  zeroAddress,
} from "viem";
import pinnedAssets from "../../contracts/config/assets.8453.json";
import { ciProblem, repositoryOf, runsProblem, type WorkflowRun } from "./ci.ts";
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
  isMisleading,
  testResult,
} from "./forge.ts";
import { type Artifact, codeHashes, hashProblems, linkedCreation } from "./hashes.ts";
import { type CompleteManifest, launchInput, PINNED, readManifest } from "./input.ts";
import {
  isMadeUp,
  PREDICTED_PATH,
  type Prediction,
  predict,
  predictedPath,
  predictions,
  predictionsProblem,
  readPredictions,
  STEPS,
  sameAddresses,
  samePrediction,
  withManifest,
} from "./predict.ts";
import {
  checkHistory,
  checkWaiting,
  type DeployStep,
  findTransactions,
  mainSteps,
  nextAction,
  readProgress,
  stepInput,
} from "./progress.ts";
import { creationFault } from "./safe.ts";
import { sha256Of } from "./sha256.ts";
import { completeJson, type RawManifest, synthetic, syntheticManifest } from "./testing.ts";

const address = (byte: number) => synthetic(byte) as Address;
const DEPLOYER = address(0x11);
const STAKER = address(0x12);
const TOKEN = address(0x99);
const HOLDER = address(0x71);
const PREDICTED = predict(DEPLOYER, STAKER);
const VALUES = {
  deployer: DEPLOYER,
  owner: address(0x21),
  guardian: address(0x22),
  treasury: address(0x23),
  depositor: address(0x24),
};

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
      "0xa9123c502d6e368558713113080ca2c0868dad6c4808242b4b1d7b191f0185f1",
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
    // The views count as well: another one means other code or another token.
    const withView = (view: Address) => ({ ...PREDICTED, views: { NVDA: view } });
    expect(samePrediction(withView(TOKEN), withView(TOKEN))).toBe(true);
    expect(samePrediction(withView(TOKEN), withView(HOLDER))).toBe(false);
    expect(samePrediction(withView(TOKEN), PREDICTED)).toBe(false);
    expect(sameAddresses(withView(TOKEN), PREDICTED)).toBe(true);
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

  test("has the manifest's multisigs, the depositor, and zeros for a token that is not launched", () => {
    expect(launchInput(m, "0xab").multisigRoles).toEqual(["owner", "guardian", "treasury"]);
    expect(launchInput(m, "0xab").multisigs).toEqual(m.multisigs);
    expect(launchInput(m, "0xab").clsr.token).toBe(zeroAddress);
    expect(launchInput(m, "0xab").depositor).toBe(m.multisigs.treasury.address);
    const other = { ...m, pool: { ...m.pool, depositor: HOLDER } };
    expect(launchInput(other, "0xab").depositor).toBe(HOLDER);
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

describe("a rehearsal's prediction", () => {
  test("lies beside its record, and only the rehearsal's own mark moves it there", () => {
    const local = predictedPath({ DEPLOYMENT_FILE: "deployments/local/8453.json" });
    expect(local.replaceAll("\\", "/")).toEndWith(
      "contracts/deployments/local/8453.predicted.json",
    );
    for (const other of [undefined, "", "deployments/8453.json", "deployments/local/other.json"])
      expect(predictedPath({ DEPLOYMENT_FILE: other })).toBe(PREDICTED_PATH);
  });

  test("is refused in the place of the real one", () => {
    const { pool, oracle } = PREDICTED.addresses; // two addresses as real ones look
    expect(isMadeUp(DEPLOYER)).toBe(true);
    expect(isMadeUp(`0x${"aB".repeat(20)}`)).toBe(true);
    expect(isMadeUp(pool)).toBe(false);
    const real = predict(pool, oracle);
    expect(predictionsProblem([real])).toBeNull();
    for (const p of [predict(DEPLOYER, oracle), predict(pool, STAKER)])
      expect(predictionsProblem([real, p])).toContain("is of a rehearsal");
    expect(
      liveProblem(["--ledger"], PREDICTED, { predictions: [PREDICTED], changed: "" }),
    ).toContain("is of a rehearsal");
  });

  test("is not the one that this commit holds", () => {
    if (existsSync(PREDICTED_PATH)) expect(predictionsProblem(readPredictions())).toBeNull();
  });
});

test("a spare deployer has a prediction of its own beside the manifest's", () => {
  const m = syntheticManifest() as CompleteManifest;
  const spare = address(0x91);
  const main = predict(m.deployer, m.clsr.stakingDeployer);
  expect(predictions(m, undefined)).toEqual([main]);
  const both = predictions(m, spare);
  expect(both).toEqual([main, predict(spare, m.clsr.stakingDeployer)]);
  // The staking contract's address stays: its deployer is the same.
  expect(both[1]?.addresses.staking).toBe(main.addresses.staking);
  expect(both[1]?.addresses.pool).not.toBe(main.addresses.pool);
  const { owner } = m.multisigs;
  for (const taken of [m.deployer, m.clsr.stakingDeployer, owner.address, ...owner.owners])
    expect(() => predictions(m, taken)).toThrow("take a fresh one");
  expect(() => predictions(m, "")).toThrow("address of a fresh account");
});

test("each prediction names its manifest's file, and the spare one the same file with the other deployer", () => {
  const m = syntheticManifest() as CompleteManifest;
  const spare = address(0x91);
  const text = `${JSON.stringify(m, null, 2)}\n`;
  const [main, other] = withManifest(predictions(m, spare), text) as [Prediction, Prediction];
  expect(main.manifestSha256).toBe(sha256Of(text));
  // Whoever has to take the spare deployer changes the address in the file and nothing else.
  const changed = text.replace(m.deployer, spare);
  expect(changed).not.toBe(text);
  expect(other.manifestSha256).toBe(sha256Of(changed));
  expect(sha256Of("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

describe("a broadcast to the live chain", () => {
  // Accounts as real ones look: a made-up one is refused.
  const { pool, oracle } = PREDICTED.addresses;
  const real = predict(pool, oracle);
  const repository = { predictions: [real], changed: "" };
  const problem = (change: object, signer = ["--ledger"]) =>
    liveProblem(signer, real, { ...repository, ...change });

  test("needs a reviewed prediction and a commit", () => {
    expect(problem({})).toBeNull();
    expect(problem({}, ["--unlocked"])).toContain("local anvil node");
    expect(problem({ predictions: [] })).toContain("launch:predict");
    const other = predict(oracle, pool);
    expect(problem({ predictions: [other] })).toContain("other deployers");
    expect(problem({ predictions: [other, real] })).toBeNull();
    const otherView = { ...real, views: { NVDA: TOKEN } };
    expect(problem({ predictions: [otherView] })).toContain("other views of the stocks");
    const changed = "M packages/core/src/index.ts";
    expect(problem({ changed })).toContain(changed);
    // The staking deploy may follow before the record of the main one is committed.
    for (const name of ["8453", "8453-proposals"])
      expect(problem({ changed: `?? contracts/deployments/${name}.json` })).toBeNull();
    const predicted = "?? contracts/deployments/8453.predicted.json";
    expect(problem({ changed: predicted })).toContain("commit this");
  });

  test("takes no other manifest than the reviewed one, also when it gives the same addresses", () => {
    const [ownFile, otherFile] = ["a1".repeat(32), "b2".repeat(32)] as const;
    const says = (reviewed: string | undefined, sent: string | undefined) =>
      liveProblem(
        ["--ledger"],
        { ...real, ...(sent ? { manifestSha256: sent } : {}) },
        {
          ...repository,
          predictions: [{ ...real, ...(reviewed ? { manifestSha256: reviewed } : {}) }],
        },
      );
    expect(says(ownFile, ownFile)).toBeNull();
    const refused = says(ownFile, otherFile);
    expect(refused).toContain("this is not the manifest that was reviewed with the addresses");
    for (const hash of [ownFile, otherFile]) expect(refused).toContain(hash);
    expect(says(undefined, otherFile)).toContain("8453.predicted.json has none");
    // The staking contract follows later, with a manifest that has $CLSR.
    expect(says(ownFile, undefined)).toBeNull();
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

  test("needs twice the gas of the simulation, and twice what posting the data costs", async () => {
    const client = (balance: bigint, perByte?: bigint) =>
      ({
        getGasPrice: async () => 5n,
        getBalance: async () => balance,
        getCode: async () => (perByte ? "0x60" : undefined),
        readContract: async ({ args: [size] }: { args: [bigint] }) => size * (perByte ?? 0n),
      }) as never;
    const cost = { gas: 100n, data: ["0x1234", "0x"] as Hex[] };
    await checkFunds(client(1_000n), DEPLOYER, cost);
    await expect(checkFunds(client(999n), DEPLOYER, cost)).rejects.toThrow("run dry");
    // 2 + 100 bytes and 100 bytes, at 3 for each.
    await checkFunds(client(2_212n, 3n), DEPLOYER, cost);
    await expect(checkFunds(client(2_211n, 3n), DEPLOYER, cost)).rejects.toThrow("run dry");
  });
});

describe("forge", () => {
  test("builds with the settings of foundry.toml alone", () => {
    expect(environmentProblem({ PATH: "x", RPC_8453: "x" }, false)).toBeNull();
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
      await expect(run(path)).rejects.toThrow("the RPC is of chain 1, not 8453");
      await expect(run(path, "--staking")).rejects.toThrow("not launched yet");
    } finally {
      delete process.env.RPC_OF_THIS_TEST;
      await other.stop(true);
    }
  }, 60_000); // it asks git, which takes seconds on a slow disk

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

/** A chain with these transactions, next to some of somebody else, as viem reads it. */
type Tx = {
  nonce: number;
  block: number;
  from?: Address;
  to?: Address | null;
  made?: Address | null;
  ok?: boolean;
  input?: Hex;
};
const HEAD = 5_000;
function fakeChain(txs: Tx[], waiting = 0) {
  const by = (block: bigint | undefined, tag?: string) =>
    txs.filter((t) => tag === "pending" || t.block <= Number(block));
  const full = (t: Tx, i: number) => ({
    from: DEPLOYER,
    to: null,
    input: "0x",
    ...t,
    hash: `0x${i}`,
  });
  return {
    getBlockNumber: async () => BigInt(HEAD),
    getTransactionCount: async (q: { blockNumber?: bigint; blockTag?: string }) =>
      by(q.blockNumber, q.blockTag).length + (q.blockTag === "pending" ? waiting : 0),
    getCode: async (q: { address: Address; blockNumber: bigint }) =>
      by(q.blockNumber).some((t) => t.ok !== false && t.made === q.address) ? "0x60" : undefined,
    readContract: async (q: { address: Address; blockNumber: bigint }) =>
      by(q.blockNumber).some((t) => t.ok !== false && t.to === q.address) ? 0n : 2n ** 256n - 1n,
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({
      transactions: [
        { hash: "0xff", from: STAKER, nonce: 0 },
        ...txs.map(full).filter((t) => t.block === Number(blockNumber)),
      ],
    }),
    getTransaction: async ({ hash }: { hash: Hex }) => full(txs[Number(hash)] as Tx, Number(hash)),
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      const t = txs[Number(hash)] as Tx;
      return { status: t.ok === false ? "reverted" : "success", contractAddress: t.made ?? null };
    },
  };
}
/** A build that has only a view, for the code hash that the hub and the list keep: this file runs without `forge build`. */
const BUILT = mkdtempSync(join(tmpdir(), "closari-built-"));
const viewArtifact = {
  deployedBytecode: {
    ...{ object: `0x60${"00".repeat(32)}`, linkReferences: {} },
    immutableReferences: { "1": [{ start: 1, length: 32 }] },
  },
};
mkdirSync(join(BUILT, "StockView.sol"), { recursive: true });
writeFileSync(join(BUILT, "StockView.sol/StockView.json"), JSON.stringify(viewArtifact));
afterAll(() => rmSync(BUILT, { recursive: true, force: true }));
const STEPS_OF = mainSteps(PREDICTED.addresses, VALUES, BUILT);
/** The opening `count` transactions as the deploy sends them, one per block. */
const sentWell = (count: number, change: Record<number, Partial<Tx>> = {}): Tx[] =>
  STEPS_OF.slice(0, count).map(({ creates, call }, nonce) => ({
    nonce,
    block: 4_000 + nonce,
    made: creates?.at ?? null,
    to: call?.to ?? null,
    ...change[nonce],
  }));

test("a node that has an error for an unknown transaction is refused before anything is sent", async () => {
  const node = (answer: (hash: Hex) => never) => ({
    getTransactionReceipt: async (q: { hash: Hex }) => answer(q.hash),
  });
  const asked: Hex[] = [];
  await checkWaiting(
    node((hash) => {
      asked.push(hash);
      throw new TransactionReceiptNotFoundError({ hash });
    }),
  );
  expect(asked[0]).toMatch(/^0x[0-9a-f]{64}$/);
  const forbidden = node(() => {
    throw new Error("HTTP request failed. Status: 403");
  });
  await expect(checkWaiting(forbidden)).rejects.toThrow(
    "use another RPC to send. Nothing was sent",
  );
  // An answer for a hash that nobody has used is no better.
  await expect(checkWaiting(node(() => ({}) as never))).rejects.toThrow("use another RPC");
});

describe("how far a deploy has come", () => {
  const once = { tries: 1, waitMs: 0 };
  const read = (client: object, atLeast = 0, patience = once) =>
    readProgress(client as never, DEPLOYER, STEPS_OF, atLeast, patience);
  const sent = (steps: number) => ({ state: "sent", steps, block: BigInt(HEAD) }) as const;

  test("is read from the chain, at one block", async () => {
    expect(STEPS_OF.map(({ key }) => key)).toEqual([...STEPS]);
    expect(STEPS_OF.map(({ creates }) => creates === null)).toEqual(STEPS.map((_, i) => i === 4));
    for (const n of [0, 1, 4, 5, 7, 12])
      expect(await read(fakeChain(sentWell(n)))).toEqual(sent(n));
    // It sent its ETH on.
    const later = [...sentWell(12), { nonce: 12, block: 4_900, to: HOLDER }];
    expect(await read(fakeChain(later))).toEqual(sent(12));
    expect(await read(fakeChain(sentWell(3), 1))).toEqual({ state: "pending" });
    const asked: unknown[] = [];
    const client = fakeChain(sentWell(6));
    const spy = new Proxy(client, {
      get:
        (target, name: keyof typeof client) => (q: { blockNumber?: bigint; blockTag?: string }) => {
          if (name !== "getBlockNumber") asked.push(q.blockTag ?? q.blockNumber);
          return (target[name] as (q: unknown) => unknown)(q);
        },
    });
    await read(spy);
    expect(new Set(asked)).toEqual(new Set([BigInt(HEAD), "pending"]));
  });

  test("has a failed step only when its transaction was found and says so", async () => {
    const failed = (step: number, reason: string) => ({ state: "failed", step, reason }) as const;
    expect(await read(fakeChain(sentWell(7, { 6: { ok: false } })))).toEqual(failed(6, "failed"));
    expect(await read(fakeChain(sentWell(5, { 4: { ok: false } })))).toEqual(failed(4, "failed"));
    const other = sentWell(7, { 6: { made: null, to: HOLDER } });
    expect(await read(fakeChain(other))).toEqual(
      failed(6, expect.stringContaining("made no contract")),
    );
    const elsewhere = sentWell(5, { 4: { to: HOLDER } });
    expect(await read(fakeChain(elsewhere))).toEqual(failed(4, expect.stringContaining("went to")));
  });

  test("a node that is behind never makes a good deploy a failed one", async () => {
    // The nonce comes from a node that has all of it, the code from one that does not.
    const behind = { ...fakeChain(sentWell(12)), getCode: async () => undefined };
    const unclear = { state: "unclear", step: 0 } as const;
    expect(await read(behind)).toEqual(unclear);
    const said = nextAction(unclear, STEPS_OF, { goesOn: true, staking: false });
    expect(said).toContain("does not show the result of transaction 0 (priorMath) yet");
    expect(said).not.toContain("new account");
    // The same when it has no history to look the transaction up in.
    const good = fakeChain(sentWell(12));
    const noHistory = async (q: { blockNumber?: bigint; blockTag?: string }) => {
      if (q.blockTag || q.blockNumber === BigInt(HEAD)) return 12;
      throw new Error("missing trie node");
    };
    expect(await read({ ...behind, getTransactionCount: noHistory })).toEqual(unclear);

    // It catches up: errors and old answers at the start do not count.
    let calls = 0;
    const slow = {
      ...good,
      getCode: async (q: { address: Address; blockNumber: bigint }) => {
        calls++;
        if (calls === 1) throw new Error("header not found");
        return calls < 4 ? undefined : good.getCode(q);
      },
    };
    expect(await read(slow, 12, { tries: 6, waitMs: 0 })).toEqual(sent(12));
    const always = { ...good, getCode: () => Promise.reject(new Error("header not found")) };
    await expect(read(always, 0, { tries: 3, waitMs: 0 })).rejects.toThrow("header not found");
  });

  test("waits for the steps that forge has reported", async () => {
    let calls = 0;
    const growing = (n: number) => fakeChain(sentWell(n));
    const client = new Proxy(growing(9), {
      get: (_, name: keyof ReturnType<typeof growing>) => {
        if (name === "getBlockNumber") calls++;
        return growing(calls < 3 ? 9 : 12)[name];
      },
    });
    expect(await read(client, 12, { tries: 6, waitMs: 0 })).toEqual(sent(12));
    expect(await read(growing(9), 12, { tries: 2, waitMs: 0 })).toEqual(sent(9));
  });

  test("says what to do", () => {
    const main = { goesOn: false, staking: false };
    const goesOn = { ...main, goesOn: true };
    const next = (progress: Parameters<typeof nextAction>[0], run = main) =>
      nextAction(progress, STEPS_OF, run);
    expect(next(sent(0))).toBeNull();
    expect(next(sent(0), goesOn)).toContain("nothing was sent yet");
    expect(next(sent(3))).toContain("3 of 12");
    expect(next(sent(3), goesOn)).toBeNull();
    expect(next(sent(12), goesOn)).toBeNull();
    expect(next({ state: "pending" }, goesOn)).toContain("still waiting");
    const failed = next({ state: "failed", step: 2, reason: "failed" }, goesOn);
    expect(failed).toContain("transaction 2 (marketImpl) failed");
    expect(failed).toContain("a new account as the deployer");
    expect(failed).toContain("The staking deployer can stay");
    const lost = { state: "failed", step: 0, reason: "failed" } as const;
    expect(next(lost, { goesOn: true, staking: true })).toContain("lost for good");
  });

  test("needs a node that keeps the state of past blocks", async () => {
    await checkHistory(fakeChain([]) as never, DEPLOYER);
    const refuses = { getTransactionCount: () => Promise.reject(new Error("missing trie node")) };
    const pruned = { ...fakeChain([]), ...refuses };
    await expect(checkHistory(pruned as never, DEPLOYER)).rejects.toThrow("archive node");
  });
});

describe("the transactions of a deploy", () => {
  const { addresses } = PREDICTED;
  const steps = [STEPS_OF[0], STEPS_OF[4]] as DeployStep[];
  const good: Tx[] = [
    { nonce: 0, block: 10, made: addresses.priorMath, input: "0xAA" },
    { nonce: 1, block: 12, to: addresses.timelock, input: "0xbb" },
  ];
  const find = (txs: Tx[]) =>
    findTransactions(fakeChain(txs) as never, DEPLOYER, steps, ["0xaa", "0xbb"], BigInt(HEAD));
  const changed = (i: number, change: Partial<Tx>) =>
    good.map((t, k) => (k === i ? { ...t, ...change } : t));

  test("are found by the account's nonce, wherever they are", async () => {
    for (const blocks of [
      [4_000, 4_001],
      [4_000, 4_000],
      [1, HEAD],
      [HEAD - 1, HEAD],
    ]) {
      const txs = good.map((t, i) => ({ ...t, block: blocks[i] as number }));
      expect((await find(txs)).map(({ block }) => Number(block))).toEqual(blocks);
    }
    expect((await find(good)).map(({ hash }) => hash)).toEqual(["0x0", "0x1"]);
  });

  test("are refused when anything differs from the prediction, or from what this build would send", async () => {
    const { pool } = addresses;
    await expect(find(changed(0, { made: pool }))).rejects.toThrow("was predicted");
    await expect(find(changed(0, { made: null }))).rejects.toThrow("was predicted");
    await expect(find(changed(1, { ok: false }))).rejects.toThrow("failed");
    await expect(find(changed(1, { to: pool }))).rejects.toThrow("went to");
    await expect(find(changed(1, { from: STAKER }))).rejects.toThrow("no transaction");
    await expect(find(changed(1, { nonce: 9 }))).rejects.toThrow("no transaction");
    // A value that only the constructor has seen, such as the pool's opening limits, shows in the input alone.
    await expect(find(changed(0, { input: "0xab" }))).rejects.toThrow("other code or other values");
  });

  test("hold the build's code and the manifest's values", async () => {
    const abi = [{ type: "constructor", inputs: [{ type: "address" }, { type: "address" }] }];
    const artifact = { abi, bytecode: { object: "0x6001", linkReferences: {} } };
    const out = join(folder, "inputs");
    await Bun.write(
      join(out, "ExchangeCalendar.sol/ExchangeCalendar.json"),
      JSON.stringify(artifact),
    );
    const calendar = STEPS_OF.find(({ key }) => key === "calendar") as DeployStep;
    const word = (a: Address) => pad(a).slice(2).toLowerCase();
    expect(stepInput(calendar, {}, out).toLowerCase()).toBe(
      `0x6001${word(addresses.timelock)}${word(addresses.factory)}`,
    );
    const { call } = STEPS_OF[4] as DeployStep;
    for (const value of [VALUES.owner, VALUES.guardian, `0x${"03".repeat(20)}` as Address])
      expect(call?.data).toContain(word(value));
    const router = STEPS_OF.find(({ key }) => key === "router") as DeployStep;
    expect(router.creates?.args.at(-1)).toBe(VALUES.treasury);
    const pool = STEPS_OF.find(({ key }) => key === "pool") as DeployStep;
    expect(pool.creates?.args.at(-1)).toBe(VALUES.depositor);
  });
});

describe("a multisig's creation", () => {
  const SAFE = address(0x5a);
  const { factories, implementations, l2Setups } = PINNED.safe;
  const at = (list: { addresses: string[] }, i: number) => list.addresses[i] as Address;
  const topic = (a: Address) => pad(a);
  const encode = (types: string[], values: unknown[]) =>
    encodeAbiParameters(types.map((type) => ({ type })) as never, values as never);
  const log = (from: Address, signature: string, topics: Hex[], data: Hex, tx = "0x01" as Hex) => ({
    address: from,
    topics: [toEventSelector(signature), ...topics] as [Hex, ...Hex[]],
    data,
    transactionHash: tx,
  });
  const created = (implementation = at(implementations, 4), factory = at(factories, 2), tx?: Hex) =>
    log(
      factory,
      "ProxyCreation(address,address)",
      [topic(SAFE)],
      encode(["address"], [implementation]),
      tx,
    );
  const setup = (initializer: Address = at(l2Setups, 1), tx?: Hex) =>
    log(
      SAFE,
      "SafeSetup(address,address[],uint256,address,address)",
      [topic(HOLDER)],
      encode(["address[]", "uint256", "address", "address"], [[HOLDER], 1n, initializer, HOLDER]),
      tx,
    );
  const changedTo = (implementation: Address) =>
    log(SAFE, "ChangedMasterCopy(address)", [], encode(["address"], [implementation]));

  test("by Safe's app passes, for every version", () => {
    expect(creationFault(SAFE, [setup(), changedTo(at(implementations, 5)), created()])).toBeNull();
    expect(creationFault(SAFE, [setup(zeroAddress), created(at(implementations, 5))])).toBeNull();
    for (const [f, i] of [
      [1, 2],
      [1, 3],
    ] as const)
      expect(
        creationFault(SAFE, [
          setup(at(l2Setups, 0)),
          created(at(implementations, i), at(factories, f)),
        ]),
      ).toBeNull();
    // Version 1.3.0 has the proxy in the data.
    const old = log(
      at(factories, 0),
      "ProxyCreation(address,address)",
      [],
      encode(["address", "address"], [SAFE, at(implementations, 1)]),
    );
    expect(creationFault(SAFE, [setup(zeroAddress), old])).toBeNull();
  });

  test("that could have hidden something is refused", () => {
    const fault = (...logs: ReturnType<typeof log>[]) => creationFault(SAFE, logs);
    expect(fault(setup())).toContain("no factory of Safe");
    expect(fault(setup(), created(undefined, HOLDER))).toContain("no factory of Safe");
    const another = { ...created(), topics: [created().topics[0], topic(HOLDER)] as [Hex, Hex] };
    expect(fault(setup(), another)).toContain("no factory of Safe");
    // Their own contract as the implementation, which writes what it likes and then sets the genuine one.
    expect(fault(setup(zeroAddress), created(HOLDER))).toContain(`implementation ${HOLDER}`);
    expect(fault(setup(HOLDER), created())).toContain(`ran the code at ${HOLDER}`);
    expect(fault(setup(), changedTo(HOLDER), created())).toContain(`changed the implementation to`);
    // Set up later, or twice in the logs: what ran in between is not known.
    expect(fault(created())).toContain("not set up");
    expect(fault(setup(zeroAddress, "0x02"), created())).toContain("not set up");
    expect(fault(setup(), setup(), created())).toContain("not set up");
  });
});

describe("CI's verdict", () => {
  const COMMIT = "ab".repeat(20);
  const REPOSITORY = 77;
  const run = (change: Partial<WorkflowRun> = {}): WorkflowRun => ({
    head_sha: COMMIT,
    event: "push",
    status: "completed",
    conclusion: "success",
    run_number: 5,
    head_repository: { id: REPOSITORY },
    ...change,
  });
  const verdict = (...runs: WorkflowRun[]) => runsProblem(runs, COMMIT, REPOSITORY);

  test("counts for this commit and this repository only, and every run has to be green", () => {
    expect(verdict(run())).toBeNull();
    expect(verdict()).toContain("has not run on abababa: push it");
    expect(verdict(run({ head_sha: "cd".repeat(20) }))).toContain("has not run");
    expect(verdict(run({ event: "pull_request" }))).toContain("has not run");
    expect(verdict(run({ head_repository: { id: 78 } }))).toContain("has not run");
    expect(verdict(run({ head_repository: null }))).toContain("has not run");
    expect(verdict(run({ status: "in_progress", conclusion: null }))).toContain("still running");
    expect(verdict(run(), run({ run_number: 6, status: "queued", conclusion: null }))).toContain(
      "still running",
    );
    expect(verdict(run({ conclusion: "failure" }))).toContain("run 5: failure");
    expect(verdict(run(), run({ run_number: 6, conclusion: "cancelled" }))).toContain("cancelled");
    expect(verdict(run(), run({ run_number: 6 }))).toBeNull();
  });

  test("names the green and the red run of one commit, and how to repeat the red one", () => {
    const [green, red] = [
      { run_number: 512, head_branch: "m9", html_url: "https://github.com/O/N/actions/runs/1" },
      { run_number: 513, head_branch: "main", html_url: "https://github.com/O/N/actions/runs/2" },
    ];
    // Whichever of the two came later.
    for (const [first, second] of [
      [run(green), run({ ...red, conclusion: "failure" })],
      [run({ ...red, conclusion: "failure" }), run(green)],
      [run({ ...green, run_number: 514 }), run({ ...red, conclusion: "failure" })],
    ] as const) {
      const said = verdict(first, second) ?? "";
      expect(said).toMatch(
        /run 51[24] on m9: success, https:\/\/github.com\/O\/N\/actions\/runs\/1/,
      );
      expect(said).toContain("run 513 on main: failure, https://github.com/O/N/actions/runs/2");
      expect(said).toContain("Re-run failed jobs");
      expect(said).toContain("gh run rerun");
    }
    expect(verdict(run(green), run(red))).toBeNull(); // repeated, and green
  });

  test("finds the repository in git's spellings", () => {
    for (const remote of [
      "git@github.com:Owner/Name.git",
      "https://github.com/Owner/Name",
      "https://user@github.com/Owner/Name.git",
      "ssh://git@github.com/Owner/Name.git",
      "git@github.com-key:Owner/Name.git\n",
    ])
      expect(repositoryOf(remote)).toBe("Owner/Name");
    expect(repositoryOf("git@example.org:Owner/Name.git")).toBeNull();
  });

  /** GitHub, which knows the repository by two names since it was renamed. */
  const github = (answer: unknown, status = 200) => {
    const asked: string[] = [];
    const get = async (url: string) => {
      const path = url.replace("https://api.github.com/", "");
      asked.push(path);
      if (/^repos\/(Owner|New-Owner)\/Name$/.test(path)) return Response.json({ id: REPOSITORY });
      if (/^repositories\/77\/actions\/workflows\/ci\.yml\/runs\?/.test(path))
        return Response.json(answer, { status });
      return Response.json({ message: "Not Found" }, { status: 404 });
    };
    return { get, asked };
  };
  const OLD = "git@github.com:Owner/Name.git";
  const none = () => null;
  const ok = { workflow_runs: [run()] };

  test("is found under the old and the new name of a renamed repository", async () => {
    for (const remote of [OLD, "https://github.com/New-Owner/Name"]) {
      const { get, asked } = github(ok);
      expect(await ciProblem(remote, COMMIT, get, none)).toBeNull();
      expect(asked[1]).toBe(
        `repositories/77/actions/workflows/ci.yml/runs?head_sha=${COMMIT}&per_page=50`,
      );
    }
    const { get } = github(ok);
    expect(await ciProblem("git@github.com:Else/Name.git", COMMIT, get, none)).toContain(
      "cannot be read",
    );
  });

  test("that cannot be read is no pass", async () => {
    const limited = github({ message: "API rate limit exceeded" }, 403).get;
    const viaGh = (path: string) => JSON.stringify(path.startsWith("repos/") ? { id: 77 } : ok);
    expect(await ciProblem(OLD, COMMIT, limited, none)).toContain("cannot be read");
    expect(await ciProblem(OLD, COMMIT, limited, viaGh)).toBeNull();
    expect(await ciProblem(OLD, COMMIT, limited, () => "not JSON")).toContain("cannot be read");
    expect(await ciProblem(OLD, COMMIT, github({}).get, none)).toContain("cannot be read");
    const offline = () => Promise.reject(new Error("offline"));
    expect(await ciProblem(OLD, COMMIT, offline, none)).toContain("cannot be read");
    expect(await ciProblem(OLD, COMMIT, offline, viaGh)).toBeNull();
    expect(await ciProblem("git@example.org:a/b.git", COMMIT, github(ok).get)).toContain(
      "not on GitHub",
    );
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
    args: [],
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
    const contracts = deployedContracts(PREDICTED.addresses, VALUES, BUILT);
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

test("the coin, the tokens and the feeds are the same in core and in the pinned files", () => {
  expect(PINNED.usdg.address).toBe(core.COIN.address);
  const stocks = core.LAUNCH_STOCKS.map(({ ticker, token, feed }) => [ticker, token, feed]);
  const { tickers, assets } = pinnedAssets;
  const own = Object.entries(assets).map(([t, a]) => [t, a.token, a.clFeed]);
  // Core has what the site shows. The pinned file can have more: stocks that are prepared to join.
  expect(own.filter(([t]) => tickers.includes(t as string))).toEqual(stocks);
  expect(tickers).toEqual(stocks.map(([t]) => t as string));
});

test("the steps are the twelve transactions of the design, and the views are none of them", () => {
  expect(STEPS).toHaveLength(12);
  expect(STEPS[4]).toBe("timelockInitialize");
  expect(STEPS.indexOf("stockViews") + 1).toBe(STEPS.indexOf("allowList"));
});

test("forge's advice to add --broadcast to its own command is not passed on", () => {
  const advice =
    "SIMULATION COMPLETE. To broadcast these transactions, add --broadcast and wallet configuration(s) to the previous command.";
  expect(isMisleading(advice)).toBe(true);
  for (const line of ["Script ran successfully.", "ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.", ""])
    expect(isMisleading(line)).toBe(false);
});

test("what forge says of its tests counts only when every one ran and passed", () => {
  const suite = "Ran 1 test suite in 5ms (4ms CPU time)";
  const ok = [
    "[PASS] test_a() (gas: 1)",
    `${suite}: 5 tests passed, 0 failed, 0 skipped (5 total tests)`,
  ];
  expect(testResult(ok)).toEqual({ passed: 5, skipped: [] });
  const one = [`${suite}: 1 tests passed, 0 failed, 0 skipped (1 total tests)`];
  expect(testResult(one).passed).toBe(1);
  const skip = "[SKIP: staking is not live yet: its address is reserved] test_staking() (gas: 0)";
  const some = [skip, `${suite}: 7 tests passed, 0 failed, 1 skipped (8 total tests)`];
  const why = "staking is not live yet: its address is reserved";
  expect(testResult(some)).toEqual({ passed: 7, skipped: [why] });
  // One that skips without a word, or that is not shown, is none that anybody allowed.
  expect(testResult([some[1] as string]).passed).toBe(0);
  expect(testResult([`${suite}: 4 tests passed, 1 failed, 0 skipped (5 total tests)`]).passed).toBe(
    0,
  );
  expect(testResult([]).passed).toBe(0);
});
