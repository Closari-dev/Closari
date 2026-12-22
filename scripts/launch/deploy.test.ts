// The deploy tools without a chain. scripts/test/e2e/deploy.test.ts runs them against a node.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, keccak256, pad, stringToHex, zeroAddress } from "viem";
import scanned from "../../contracts/deployments/4663-assets.json";
import {
  type Artifact,
  type Contract,
  checkCode,
  compareCode,
  deployedContracts,
  expectedCode,
} from "./code.ts";
import {
  confirm,
  confirmation,
  copyLines,
  deploy,
  isAnvil,
  liveProblem,
  type Options,
  parseArgs,
  sentTransactions,
} from "./deploy.ts";
import { type CompleteManifest, launchInput, PINNED, readManifest } from "./input.ts";
import { predict, STEPS, samePrediction } from "./predict.ts";
import { completeJson, type RawManifest, synthetic, syntheticManifest } from "./testing.ts";

const address = (byte: number) => synthetic(byte) as Address;
const DEPLOYER = address(0x11);
const STAKER = address(0x12);
const TOKEN = address(0x99);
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
    expect(parseArgs(["--broadcast", "--resume", "--account", "deployer"])).toMatchObject({
      resume: true,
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
    expect(parseArgs(["--resume"])).toContain("goes with --broadcast");
    expect(parseArgs(["--broadcast", "--account"])).toContain("needs a value");
    expect(parseArgs(["--manifest", "--staking"])).toContain("needs a value");
  });
});

describe("a broadcast to the live chain", () => {
  const live = {
    signer: ["--ledger"],
    prediction: PREDICTED,
    committed: PREDICTED,
    changed: "",
  };

  test("needs a reviewed prediction and a commit", () => {
    expect(liveProblem(live)).toBeNull();
    expect(liveProblem({ ...live, signer: ["--unlocked"] })).toContain("local anvil node");
    expect(liveProblem({ ...live, committed: null })).toContain("launch:predict");
    expect(liveProblem({ ...live, committed: predict(STAKER, DEPLOYER) })).toContain("other");
    const changed = "M contracts/src/HousePool.sol";
    expect(liveProblem({ ...live, changed })).toContain(changed);
    // The staking deploy may follow before the record of the main one is committed.
    expect(liveProblem({ ...live, changed: "?? contracts/deployments/4663.json" })).toBeNull();
    const predicted = "?? contracts/deployments/4663.predicted.json";
    expect(liveProblem({ ...live, changed: predicted })).toContain("commit this");
  });

  test("needs the phrase, typed in full", () => {
    const asked: string[] = [];
    const answer = (text: string | null) => (question: string) => {
      asked.push(question);
      return text;
    };
    const phrase = confirmation(DEPLOYER, false);
    expect(phrase).toContain(DEPLOYER);
    expect(() => confirm(phrase, answer(phrase))).not.toThrow();
    expect(asked[0]).toContain(phrase);
    for (const wrong of [null, "", "y", "yes", phrase.slice(0, -1), confirmation(DEPLOYER, true)])
      expect(() => confirm(phrase, answer(wrong))).toThrow("nothing was sent");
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

describe("what was sent", () => {
  const { addresses } = PREDICTED;
  const expected = [
    { name: "priorMath", creates: addresses.priorMath },
    { name: "timelockInitialize", creates: null, calls: addresses.timelock },
  ];
  type Sent = {
    from: Address;
    nonce: number;
    to: Address | null;
    made: Address | null;
    ok: boolean;
  };
  const good: Sent[] = [
    { from: DEPLOYER, nonce: 0, to: null, made: addresses.priorMath, ok: true },
    { from: DEPLOYER, nonce: 1, to: addresses.timelock, made: null, ok: true },
  ];
  const check = (sent: Sent[]) => {
    const at = (hash: Hex) => sent[Number(hash)] as Sent;
    const client = {
      getTransaction: async ({ hash }: { hash: Hex }) => at(hash),
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => ({
        status: at(hash).ok ? "success" : "reverted",
        contractAddress: at(hash).made,
        blockNumber: 7n + BigInt(at(hash).nonce),
      }),
    };
    const hashes = sent.map((_, i): Hex => `0x${i}`);
    return sentTransactions(client as never, hashes, DEPLOYER, expected);
  };
  const changed = (i: number, change: Partial<Sent>) =>
    good.map((s, k) => (k === i ? { ...s, ...change } : s));

  test("is every transaction, in the order of the nonces", async () => {
    const both = [
      { hash: "0x0", block: 7 },
      { hash: "0x1", block: 8 },
    ];
    expect(await check(good)).toEqual(both as never);
    expect((await check([...good].reverse())).map(({ block }) => block)).toEqual([7, 8]);
  });

  test("is refused when anything differs from the prediction", async () => {
    await expect(check(changed(0, { made: addresses.pool }))).rejects.toThrow("was predicted");
    await expect(check(changed(0, { made: null }))).rejects.toThrow("was predicted");
    await expect(check(changed(1, { ok: false }))).rejects.toThrow("failed");
    await expect(check(changed(1, { to: addresses.pool }))).rejects.toThrow("went to");
    await expect(check(changed(1, { from: STAKER }))).rejects.toThrow("not one of this deploy");
    await expect(check(changed(1, { nonce: 9 }))).rejects.toThrow("not one of this deploy");
    await expect(check(good.slice(0, 1))).rejects.toThrow("timelockInitialize was not sent");
  });
});

describe("the code of a contract", () => {
  const libraries = { PriorMath: address(0xa1), MarketSettlement: address(0xb2) };
  const word = (v: Hex) => pad(v, { size: 32 }).slice(2);
  /** 2 bytes, a library's address, 1 byte, a word for each of two immutables, 1 byte. */
  const artifact = (over: Partial<Artifact["deployedBytecode"]> = {}): Artifact => ({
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
