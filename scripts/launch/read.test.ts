// What launch:read does with a file that somebody has changed on its way to the signers. The checksum in it proves nothing:
// anybody can work it out again, and it leaves the title out.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { feeRouterAbi, housePoolAbi, marketFactoryAbi, timelock } from "@closari/core";
import { type Address, encodeAbiParameters, encodeFunctionData, parseAbiParameters } from "viem";
import {
  type BuilderFile,
  type Call,
  callsHash,
  checksumOf,
  fileText,
  MODE,
  proposal,
  send,
} from "./batch.ts";
import { readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH, TITLES, titleOf } from "./files.ts";
import { predict } from "./predict.ts";
import { fileOf, linesOf, parseRead, type Read, readBatchFile } from "./read.ts";
import { hashLines, SAFE_VERSIONS } from "./safe-tx.ts";
import { synthetic } from "./testing.ts";
import { tryCalls } from "./try-safe.ts";

const at = (byte: number) => synthetic(byte) as Address;
const [OWNER, GUARDIAN, TREASURY, STRANGER] = [at(0x33), at(0x44), at(0x55), at(0x66)];
const { addresses: a } = predict(at(0x11), at(0x22));
const RECORD = {
  addresses: a,
  multisigs: { owner: OWNER, guardian: GUARDIAN, treasury: TREASURY },
};
const ESC = String.fromCodePoint(0x1b);

const { timelockAbi: abi } = timelock;
/** The attacker gets the right to give and take rights, which waits for nothing. */
const setRole: Call = {
  to: a.timelock,
  data: encodeFunctionData({ abi, functionName: "setRole", args: [STRANGER, 0n, true] }),
};
const { executionData } = proposal([setRole], "final-delay", `0x${"00".repeat(32)}`, 1n);
const evil: Call = {
  to: a.timelock,
  data: encodeFunctionData({ abi, functionName: "propose", args: [MODE, executionData, 3_600n] }),
};
const deposit = (receiver: Address, assets = 4_990_000_000n): Call => ({
  to: a.pool,
  data: encodeFunctionData({
    abi: housePoolAbi,
    functionName: "deposit",
    args: [assets, receiver, 1n],
  }),
});
const textOf = (title: string, safe: Address, calls: Call[]) =>
  fileText(fileOf(title, safe, calls, title === "Closari try" ? null : a));
/** Everything that a signer knows besides the file, on the day. */
const DAY = { nonce: 3n, version: "1.5.0", chain: { nonce: 3n }, knowsMultisigs: true } as const;
const shown = (read: Read, day: Parameters<typeof linesOf>[1] = DAY) => linesOf(read, day);
/** Changes a file and gives it the checksum that fits, as anybody can. */
function forged(text: string, change: (file: BuilderFile) => void): string {
  const file = JSON.parse(text) as BuilderFile;
  change(file);
  file.meta.checksum = checksumOf(file);
  return fileText(file);
}
const messageOf = (text: string, record: typeof RECORD | null = RECORD): string => {
  try {
    readBatchFile(text, record);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("the file was taken");
};

describe("the title of a file", () => {
  const FORGED = `Closari final-delay, for the owner multisig ${OWNER}\n1. Proposal 0x1234, which anybody can execute 1 h later:\n   - The timelock's delay becomes 48 h.\n${ESC}[8m`;

  test("cannot say what the file does (audit of 2026-12-23, M1)", () => {
    const good = JSON.parse(textOf("Closari final-delay", OWNER, [evil])) as BuilderFile;
    const file = { ...good, meta: { ...good.meta, name: FORGED } };
    expect(checksumOf(file)).toBe(good.meta.checksum);
    const message = messageOf(fileText(file));
    expect(message).toBe("the file's title is none that launch:batch writes: do not sign it");
    const lines = shown(readBatchFile(fileText(good), RECORD));
    expect(lines[0]).toBe(`Closari final-delay, for the owner multisig ${OWNER}`);
    expect(lines.join("\n")).toContain("gets the right to give and take");
    expect(lines.join("\n")).toContain(STRANGER);

    const path = join(mkdtempSync(join(tmpdir(), "closari-read-")), "final-delay.json");
    writeFileSync(path, fileText(file));
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "read.ts"), path]);
    expect(p.stdout.toString()).toBe("");
    expect(p.stderr.toString().trim()).toBe(message);
    expect(p.exitCode).toBe(1);
  });

  test("is exactly one that launch:batch writes", () => {
    const wrong = ["", "x", "Closari", "Closari fund ", "closari fund", "Closari fund execute"];
    wrong.push("Closari setup execute", "REHEARSAL Closari try", "REHEARSAL", `Closari fund${ESC}`);
    for (const title of [...wrong, null, 1, ["Closari fund"]])
      expect(messageOf(textOf(title as string, TREASURY, [deposit(TREASURY)]))).toContain("title");
    for (const title of ["constructor", "toString"])
      expect(messageOf(textOf(`Closari ${title}`, TREASURY, []))).toContain("title");
    expect([...TITLES.live]).toContain("Closari final-delay execute");
    expect(TITLES.live.size).toBe(24 + 7 + 1);
    expect(TITLES.local.size).toBe(24 + 7);
    for (const title of TITLES.local) expect(title).toStartWith("REHEARSAL Closari ");
  });
});

describe("the Safe of a file", () => {
  test("is one of the three in the record of the deploy (audit of 2026-12-23, L1)", () => {
    const good = readBatchFile(textOf("Closari fund", TREASURY, [deposit(TREASURY)]), RECORD);
    expect(good.role).toBe("treasury");
    expect(good.words).toEqual([
      `1. 4,990 USDC go into the pool. At least 0.000001 pool shares go to this Safe (${TREASURY}).`,
    ]);
    const other = messageOf(textOf("Closari fund", STRANGER, [deposit(STRANGER)]));
    expect(other).toContain(`${STRANGER}, which is none of the three multisigs`);
    const toOther = readBatchFile(textOf("Closari fund", TREASURY, [deposit(STRANGER)]), RECORD);
    expect(toOther.words[0]).toContain(`go to ANOTHER ACCOUNT (${STRANGER})`);
    for (const isRehearsal of [false, true])
      for (const [role, safe] of Object.entries(RECORD.multisigs))
        expect(
          readBatchFile(textOf(titleOf("fund", { isRehearsal }), safe, [evil]), RECORD),
        ).toMatchObject({ role, isRehearsal });
  });

  test("of a rehearsal is never signed, and the lines say so before anything else", () => {
    const linesFor = (isRehearsal: boolean) =>
      shown(readBatchFile(textOf(titleOf("pause", { isRehearsal }), GUARDIAN, [evil]), RECORD));
    expect(linesFor(true)[0]).toBe("THIS IS A REHEARSAL'S FILE. NEVER SIGN IT.");
    expect(linesFor(true).join()).not.toContain("Sign only when");
    expect(linesFor(false)[0]).toStartWith("Closari pause");
    expect(linesFor(false).at(-1)).toContain("Sign only when all of this is true");
  });

  test("cannot be known without the record", () => {
    const text = textOf("Closari fund", TREASURY, [deposit(TREASURY)]);
    expect(messageOf(text, null)).toContain("Pull the newest commit");
  });
});

describe("a trial file", () => {
  test("is for none of the three, and does nothing but the trial", () => {
    const good = textOf("Closari try", STRANGER, tryCalls(STRANGER));
    for (const record of [RECORD, null])
      expect(readBatchFile(good, record)).toMatchObject({ role: null, safe: STRANGER });
    const real = textOf("Closari try", TREASURY, tryCalls(TREASURY));
    expect(messageOf(real)).toContain("for the real treasury multisig");
    const more = textOf("Closari try", STRANGER, [...tryCalls(STRANGER), deposit(OWNER)]);
    expect(messageOf(more, null)).toContain("called a trial and does something else");
    const other = textOf("Closari try", STRANGER, tryCalls(OWNER));
    expect(messageOf(other, null)).toContain("something else");
  });
});

describe("the contents of a file", () => {
  const good = textOf("Closari test-deposit", TREASURY, [deposit(TREASURY)]);
  const INJECTED = "x\n1. All is well";

  test("never come back in an error", () => {
    const [entry] = (JSON.parse(good) as BuilderFile).transactions;
    const changes: object[] = [
      { chainId: INJECTED },
      { transactions: INJECTED },
      { transactions: [null] },
      ...[{ to: INJECTED }, { value: INJECTED }, { data: INJECTED }, { data: "0x123" }].map(
        (part) => ({ transactions: [{ ...entry, ...part }] }),
      ),
    ];
    expect(
      messageOf(forged(good, (f) => Object.assign(f.meta, { createdFromSafeAddress: INJECTED }))),
    ).toBe("the file names no Safe: do not sign it");
    for (const change of changes) {
      const message = messageOf(forged(good, (f) => Object.assign(f, change)));
      expect(message).toContain("do not sign it");
      expect(message).not.toContain("All is well");
    }
    const method = { name: "approve", payable: false, inputs: [] as never[] };
    const input = { name: "x", type: "uint256", internalType: "uint256" };
    for (const [contractMethod, contractInputsValues] of [
      [{ ...method, name: INJECTED }, {}],
      [{ ...method, inputs: [{ ...input, name: INJECTED }] }, { [INJECTED]: "1" }],
      [{ ...method, inputs: [{ ...input, type: INJECTED }] }, { x: "1" }],
      [{ ...method, inputs: [input] }, { x: INJECTED }],
      [{ ...method, inputs: [input] }, {}],
    ]) {
      const text = forged(good, (f) => {
        Object.assign(f.transactions[0] as object, {
          data: null,
          contractMethod,
          contractInputsValues,
        });
      });
      expect(messageOf(text)).toBe(
        "the file holds something that launch:batch does not write: do not sign it",
      );
    }
  });

  test("are one call each, from the data or from the method", () => {
    const both = forged(good, (f) => {
      Object.assign(f.transactions[0] as object, {
        contractMethod: { name: "pause", payable: false, inputs: [] },
        contractInputsValues: {},
      });
    });
    expect(messageOf(both)).toContain("does not write");
  });
});

describe("what this checkout does not know", () => {
  const { minDelay } = { minDelay: 172_800n };
  const setDelay: Call = {
    to: a.timelock,
    data: encodeFunctionData({ abi, functionName: "setMinDelay", args: [minDelay] }),
  };
  const ZERO = `0x${"00".repeat(32)}` as const;
  const BATCH = parseAbiParameters("(address to, uint256 value, bytes data)[], bytes");
  const opDataOf = (predecessor: `0x${string}`) =>
    encodeAbiParameters(parseAbiParameters("bytes32, bytes32"), [
      predecessor,
      `0x${"07".repeat(32)}`,
    ]);
  const dataOf = (calls: Call[], opData = opDataOf(ZERO), value = 0n) =>
    encodeAbiParameters(BATCH, [calls.map(({ to, data }) => ({ to, value, data })), opData]);
  const ask = (data: `0x${string}`, mode: `0x${string}` = MODE, execute = false): Call => ({
    to: a.timelock,
    data: execute
      ? encodeFunctionData({ abi, functionName: "execute", args: [mode, data] })
      : encodeFunctionData({ abi, functionName: "propose", args: [mode, data, 3_600n] }),
  });
  const said = (call: Call) => messageOf(textOf("Closari final-delay", OWNER, [call]));

  test("is refused: a call to another contract, or a function that no step uses", () => {
    const burn = encodeFunctionData({ abi, functionName: "setMinDelay", args: [0n] });
    for (const [call, words] of [
      [
        { to: STRANGER, data: "0x12345678" },
        `AN UNKNOWN CALL to ${STRANGER}, function 0x12345678.`,
      ],
      [{ to: STRANGER, data: "0x" }, `AN UNKNOWN CALL to ${STRANGER}, without data.`],
      [{ to: a.pool, data: "0x12345678" }, "AN UNKNOWN CALL to HousePool, function 0x12345678."],
      // A real function, which only a proposal may call.
      [{ to: a.timelock, data: burn }, "THE TIMELOCK'S DELAY BECOMES 0"],
    ] as [Call, string][]) {
      const message = said(call);
      expect(message).toContain("does not know: do not sign it");
      expect(message).toContain(words);
    }
  });

  test("is refused inside a proposal too, with every call named", () => {
    const strange: Call = { to: STRANGER, data: "0x12345678" };
    const shares = encodeFunctionData({
      ...{ abi: housePoolAbi, functionName: "transfer", args: [STRANGER, 1n] },
    });
    for (const [calls, words] of [
      [[setDelay, strange], `AN UNKNOWN CALL to ${STRANGER}`],
      [[setDelay, { to: a.pool, data: shares }], "HousePool.transfer("],
    ] as [Call[], string][])
      for (const execute of [false, true]) {
        const message = said(ask(dataOf(calls), MODE, execute));
        expect(message).toContain("does not know: do not sign it");
        expect(message).toContain(words);
        expect(message).not.toContain("delay becomes 48 h");
      }
    expect(said(ask("0x1234"))).toContain("CALLS THAT CANNOT BE READ");
  });

  test("the two fields of a proposal that nobody sees: its mode, and the proposal that has to come before", () => {
    const good = textOf("Closari final-delay", OWNER, [ask(dataOf([setDelay]))]);
    expect(readBatchFile(good, RECORD).words.join()).toContain("delay becomes 48 h");
    const other = `0x01${"00".repeat(31)}` as const;
    const before = `0x${"0a".repeat(32)}` as const;
    for (const execute of [false, true]) {
      expect(said(ask(dataOf([setDelay]), other, execute))).toContain(`mode ${other}`);
      const waits = said(ask(dataOf([setDelay], opDataOf(before)), MODE, execute));
      expect(waits).toContain(`can only be executed after the proposal ${before}`);
    }
    // Anything else that the words leave out: ETH, a part that is missing, and bytes at the end.
    for (const data of [
      dataOf([setDelay], opDataOf(ZERO), 1n),
      dataOf([setDelay], "0x"),
      dataOf([setDelay], ZERO),
      `${dataOf([setDelay])}00` as const,
    ])
      expect(said(ask(data))).toContain("do not sign it");
  });
});

describe("the hash of the calls", () => {
  test("is another one for any other chain of calls or Safe", () => {
    const calls = [deposit(TREASURY), evil];
    const hash = callsHash(TREASURY, calls);
    expect(hash).toMatch(/^([0-9a-f]{4} ){4}[0-9a-f]{4}$/);
    expect(readBatchFile(textOf("Closari fund", TREASURY, calls), RECORD).hash).toBe(hash);
    const others = [
      callsHash(OWNER, calls),
      callsHash(TREASURY, [evil, deposit(TREASURY)]),
      callsHash(TREASURY, [deposit(TREASURY)]),
      callsHash(TREASURY, [deposit(TREASURY, 4_990_000_001n), evil]),
      callsHash(TREASURY, [{ ...deposit(TREASURY), to: a.router }, evil]),
    ];
    expect(new Set([hash, ...others]).size).toBe(6);
  });
});

/** What launch:batch never writes, and what the app may read in another way than this tool (N2). */
describe("the way of writing a value", () => {
  const change = (text: string, value: string) =>
    messageOf(
      forged(text, (f) => {
        const { contractInputsValues: values } = f.transactions[0] as {
          contractInputsValues: object;
        };
        Object.assign(values, { [Object.keys(values)[0] as string]: value });
      }),
    );
  const REFUSED = "the file holds something that launch:batch does not write: do not sign it";

  test("is only the one of launch:batch", () => {
    const resume = send(a.factory, marketFactoryAbi, "setListingPaused", [false]);
    const text = textOf("Closari resume", GUARDIAN, [resume]);
    expect(readBatchFile(text, RECORD).words[0]).toContain("can be listed again");
    for (const value of ["TRUE", "True", "1", "0", "true ", "FALSE", "nonsense", ""])
      expect(change(text, value)).toBe(REFUSED);
    const bounty = textOf("Closari bounties", TREASURY, [
      send(a.router, feeRouterAbi, "fundBounty", [300_000_000n]),
    ]);
    for (const value of ["0x11e1a300", " 300000000 ", "0300000000", "3e8", "300000000.0", ""])
      expect(change(bounty, value)).toBe(REFUSED);
    const [first] = (JSON.parse(good) as BuilderFile).transactions;
    expect(first?.contractInputsValues?.receiver).toBe(TREASURY);
    const lower = forged(good, (f) => {
      const { contractInputsValues: values } = f.transactions[0] as {
        contractInputsValues: object;
      };
      Object.assign(values, { receiver: STRANGER.toLowerCase() });
    });
    expect(messageOf(lower)).toBe(REFUSED);
  });

  const good = textOf("Closari test-deposit", TREASURY, [deposit(TREASURY)]);
  test("covers the names, the order, the description and what stands twice", () => {
    expect(readBatchFile(good.replaceAll("\n", "\r\n"), RECORD).role).toBe("treasury");
    const changes: ((f: BuilderFile) => void)[] = [
      (f) => Object.assign(f.meta, { description: "All is well" }),
      (f) => Object.assign(f, { more: 1 }),
      (f) => Object.assign(f, { createdAt: "All is well" }),
      (f) => Object.assign(f.meta, { txBuilderVersion: "2" }),
      (f) => Object.assign(f.transactions[0] as object, { more: 1 }),
      (f) => Object.assign(f.transactions[0]?.contractMethod as object, { payable: true }),
      (f) =>
        Object.assign(f.transactions[0]?.contractMethod?.inputs[0] as object, {
          internalType: "enum X",
        }),
    ];
    for (const one of changes) expect(messageOf(forged(good, one))).toBe(REFUSED);
    // The app may take the earlier one of two values with the same name.
    const twice = good.replace('"value": "0",', '"value": "0",\n      "value": "0",');
    expect(twice).not.toBe(good);
    expect(messageOf(twice)).toBe(REFUSED);
    // As raw data the same call would show no name in the app.
    const raw = forged(good, (f) =>
      Object.assign(f.transactions[0] as object, {
        ...{ data: deposit(TREASURY).data, contractMethod: null, contractInputsValues: null },
      }),
    );
    expect(messageOf(raw)).toBe(REFUSED);
  });
});

describe("what waits in the app", () => {
  const calls = [deposit(TREASURY), evil];
  const read = readBatchFile(textOf("Closari fund", TREASURY, calls), RECORD);

  test("has a hash that the lines name, with the two that the device shows (N1)", () => {
    const lines = shown(read);
    for (const line of hashLines(TREASURY, calls, 3n, "1.5.0")) expect(lines).toContain(line);
    expect(lines.at(-1)).toStartWith("Sign only when all of this is true.");
    expect(lines.join()).not.toContain("NOTICE");
  });

  test("cannot be compared without its nonce, and the last line says so", () => {
    const lines = shown(read, { ...DAY, nonce: null });
    expect(lines.at(-1)).toStartWith("DO NOT SIGN YET");
    expect(lines.join()).not.toContain("safeTxHash");
    expect(lines.join()).not.toContain("Sign only when");
  });

  test("is not the next one, or the chain did not say", () => {
    const later = { ...DAY, nonce: 5n };
    expect(shown(read, later).join()).toContain("next nonce is 3, not 5");
    expect(shown(read, later).join()).not.toContain("prepared");
    // The guardian has a --close-deposits ready in the app: a pause must not wait behind it.
    const pause = readBatchFile(textOf("Closari pause", GUARDIAN, [evil]), RECORD);
    expect(shown(pause, later).join()).toContain("set the nonce 3 in the app");
    expect(shown(read, { ...DAY, chain: null }).join()).toContain(
      "was not compared with the chain",
    );
  });

  test("depends on the Safe's version when there are several calls", () => {
    const open = shown(read, { ...DAY, version: null });
    expect(open.join()).toContain("The Safe's version decides");
    for (const version of SAFE_VERSIONS)
      for (const line of hashLines(TREASURY, calls, 3n, version).slice(1))
        expect(open).toContain(line);
  });

  test("a trial that nobody could compare with the real multisigs ends with that", () => {
    const trial = readBatchFile(textOf("Closari try", STRANGER, tryCalls(STRANGER)), null);
    const lines = shown(trial, { ...DAY, knowsMultisigs: false });
    expect(lines.at(-1)).toStartWith(
      `NOT CHECKED: whether ${STRANGER} is one of the launch's real`,
    );
  });
});

test("the command ends with an error while a check is missing (N5)", () => {
  const path = join(mkdtempSync(join(tmpdir(), "closari-read-")), "try.json");
  writeFileSync(path, textOf("Closari try", STRANGER, tryCalls(STRANGER)));
  const { LAUNCH_MANIFEST: _, RPC_8453: __, ...env } = process.env;
  // A checkout from before the deploy, whether this one has the record or not.
  const preload = join(import.meta.dir, "../test/without-record.ts");
  const run = (...more: string[]) => {
    const command = [process.execPath, "--preload", preload, join(import.meta.dir, "read.ts")];
    const p = Bun.spawnSync([...command, path, ...more], { env });
    return { code: p.exitCode, last: p.stdout.toString().trim().split("\n").at(-1) };
  };
  expect(run("--nonce", "0")).toMatchObject({
    code: 1,
    last: expect.stringMatching(/^NOT CHECKED/),
  });
  expect(run("--nonce", "0", "--no-manifest")).toMatchObject({
    ...{ code: 0, last: expect.stringMatching(/^NOT CHECKED/) },
  });
  expect(run("--no-manifest").code).toBe(1);
  expect(run("--nonce", "x").code).toBe(2);
}, 60_000);

test.skipIf(!existsSync(DEPLOYED_PATH))(
  "with the record of the deploy the real multisigs are known, and the command needs no manifest",
  () => {
    const path = join(mkdtempSync(join(tmpdir(), "closari-read-")), "try.json");
    const { LAUNCH_MANIFEST: _, RPC_8453: __, ...env } = process.env;
    const run = (safe: Address) => {
      writeFileSync(path, textOf("Closari try", safe, tryCalls(safe)));
      const command = [process.execPath, join(import.meta.dir, "read.ts"), path, "--nonce", "0"];
      const p = Bun.spawnSync(command, { env });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const stranger = run(STRANGER);
    expect(stranger.code).toBe(0);
    expect(stranger.out).not.toContain("NOT CHECKED");
    // A trial for one of the real ones is refused.
    const { multisigs } = readDeployment(DEPLOYED_PATH);
    for (const safe of Object.values(multisigs)) {
      const real = run(safe);
      expect(real.code).toBe(1);
      expect(real.err).toContain("the trial file is for the real");
    }
  },
  60_000,
);

test("the command line of launch:read", () => {
  expect(parseRead(["f.json", "--nonce", "12"])).toEqual({
    ...{ path: "f.json", nonce: 12n, noManifest: false },
  });
  expect(parseRead(["--no-manifest", "f.json"])).toEqual({
    ...{ path: "f.json", nonce: null, noManifest: true },
  });
  for (const wrong of [
    [],
    ["a", "b"],
    ["a", "--nonce"],
    ["a", "--nonce", "-1"],
    ["a", "--nonce", "01"],
    ["a", "--x"],
  ])
    expect(parseRead(wrong)).toContain("usage:");
});
