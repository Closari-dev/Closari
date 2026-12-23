// What launch:read does with a file that somebody has changed on its way to the signers. The checksum in it proves nothing:
// anybody can work it out again, and it leaves the title out.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { housePoolAbi, timelock } from "@closari/core";
import { type Address, encodeFunctionData } from "viem";
import {
  type BuilderFile,
  builderFile,
  type Call,
  callsHash,
  checksumOf,
  MODE,
  proposal,
} from "./batch.ts";
import { TITLES, titleOf } from "./files.ts";
import { predict } from "./predict.ts";
import { linesOf, readBatchFile } from "./read.ts";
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
  JSON.stringify(builderFile(title, [], safe, calls, 0));
/** Changes a file and gives it the checksum that fits, as anybody can. */
function forged(text: string, change: (file: BuilderFile) => void): string {
  const file = JSON.parse(text) as BuilderFile;
  change(file);
  file.meta.checksum = checksumOf(file);
  return JSON.stringify(file);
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
    const message = messageOf(JSON.stringify(file));
    expect(message).toBe("the file's title is none that launch:batch writes: do not sign it");
    const lines = linesOf(readBatchFile(JSON.stringify(good), RECORD));
    expect(lines[0]).toBe(`Closari final-delay, for the owner multisig ${OWNER}`);
    expect(lines.join("\n")).toContain("gets the right to give and take");
    expect(lines.join("\n")).toContain(STRANGER);

    const path = join(mkdtempSync(join(tmpdir(), "closari-read-")), "final-delay.json");
    writeFileSync(path, JSON.stringify(file));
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
    expect(TITLES.live.size).toBe(18 + 4 + 1);
    expect(TITLES.local.size).toBe(18 + 4);
    for (const title of TITLES.local) expect(title).toStartWith("REHEARSAL Closari ");
  });
});

describe("the Safe of a file", () => {
  test("is one of the three in the record of the deploy (audit of 2026-12-23, L1)", () => {
    const good = readBatchFile(textOf("Closari fund", TREASURY, [deposit(TREASURY)]), RECORD);
    expect(good.role).toBe("treasury");
    expect(good.words).toEqual([
      `1. 4,990 USDG go into the pool. At least 0.000001 pool shares go to this Safe (${TREASURY}).`,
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
      linesOf(readBatchFile(textOf(titleOf("pause", { isRehearsal }), GUARDIAN, [evil]), RECORD));
    expect(linesFor(true)[0]).toBe("THIS IS A REHEARSAL'S FILE. NEVER SIGN IT.");
    expect(linesFor(true).join()).not.toContain("Sign only when");
    expect(linesFor(false)[0]).toStartWith("Closari pause");
    expect(linesFor(false).at(-1)).toContain("Sign only when this hash");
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
    expect(messageOf(more)).toContain("called a trial and does something else");
    expect(messageOf(textOf("Closari try", STRANGER, tryCalls(OWNER)))).toContain("something else");
  });
});

describe("the contents of a file", () => {
  const good = textOf("Closari test-deposit", TREASURY, [
    { ...deposit(TREASURY), method: undefined } as unknown as Call,
  ]);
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
    ).toBe("the file holds something that launch:batch does not write: do not sign it");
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
