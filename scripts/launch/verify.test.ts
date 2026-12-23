// Publishing the sources, with made-up services. The rehearsal (scripts/test/e2e/dry-run.test.ts) runs the proof with the real
// compiler on the real build.
import { describe, expect, test } from "bun:test";
import type { Address, Hex } from "viem";
import { synthetic } from "./testing.ts";
import { explorer, type Http, parseVerify, publishAll, type Request, sourcify } from "./verify.ts";

const AT = synthetic(0x5a) as Address;
const FILE = "src/HousePool.sol";
const request = (header = "BUSL-1.1"): Request => ({
  ...{ name: "HousePool", at: AT, identifier: `${FILE}:HousePool` },
  compilerVersion: "0.8.28+commit.7893614a",
  input: {
    language: "Solidity",
    sources: {
      [FILE]: { content: `// SPDX-License-Identifier: ${header}\ncontract HousePool {}` },
    },
    settings: {
      ...{ remappings: [], optimizer: { enabled: true, runs: 1 }, evmVersion: "cancun" },
      ...{ metadata: { bytecodeHash: "none" }, libraries: {} },
    },
  },
  ...{ args: "00ff", creation: "0x600000ff" as Hex, transaction: `0x${"77".repeat(32)}` as Hex },
});
const FAST = { tries: 3, waitMs: 0 };
type Reply = { status?: number; body: unknown };
/** A service that gives these answers one after the other, and what it was asked. */
function service(...replies: Reply[]) {
  const asked: { url: string; body: string }[] = [];
  const http: Http = async (url, init) => {
    asked.push({ url, body: String(init?.body ?? "") });
    const { status = 200, body } = replies.shift() ?? { status: 500, body: {} };
    return Response.json(body, { status });
  };
  return { http, asked };
}

describe("Sourcify", () => {
  const unknown = { status: 404, body: {} };
  const accepted = { status: 202, body: { verificationId: "job" } };
  const done = { body: { isJobCompleted: true } };
  const says = async (...replies: Reply[]) => {
    const { http, asked } = service(...replies);
    return { problem: await sourcify(http, FAST).publish(request()), asked };
  };

  test("gets the sources, the compiler, the name and the transaction, and is asked for the result", async () => {
    const both = { body: { creationMatch: "match", runtimeMatch: "exact_match" } };
    const pending = { body: { isJobCompleted: false } };
    const { problem, asked } = await says(unknown, accepted, pending, done, both);
    expect(problem).toBeNull();
    expect(asked[1]?.url).toBe(`https://sourcify.dev/server/v2/verify/4663/${AT}`);
    expect(JSON.parse(asked[1]?.body ?? "")).toEqual({
      ...{ stdJsonInput: request().input, compilerVersion: "0.8.28+commit.7893614a" },
      ...{
        contractIdentifier: `${FILE}:HousePool`,
        creationTransactionHash: request().transaction,
      },
    });
    expect(asked[2]?.url).toBe("https://sourcify.dev/server/v2/verify/job");
  });

  test("is sent nothing for a contract that it has already", async () => {
    const both = { body: { creationMatch: "exact_match", runtimeMatch: "match" } };
    const { problem, asked } = await says(both);
    expect(problem).toBeNull();
    expect(asked).toHaveLength(1);
  });

  test("a refusal, half a match and silence are open", async () => {
    const error = { customCode: "no_match", message: "The bytecodes don't match." };
    const failed = { body: { isJobCompleted: true, error } };
    expect((await says(unknown, accepted, failed)).problem).toBe(
      "no_match: The bytecodes don't match.",
    );
    const half = { body: { creationMatch: null, runtimeMatch: "match" } };
    expect((await says(unknown, accepted, done, half)).problem).toContain("no creationMatch");
    const limited = { status: 429, body: { message: "slow down" } };
    expect((await says(unknown, limited)).problem).toBe("it answers 429: slow down");
    expect((await says(unknown, accepted)).problem).toContain("has not answered yet");
  });
});

describe("the explorer", () => {
  const KEY = ["proapi", "example"].join("_");
  const says = async (replies: Reply[], header?: string) => {
    const { http, asked } = service(...replies);
    const to = explorer("https://explorer.example.org/v2/api", KEY, http, FAST);
    return { problem: await to.publish(request(header)), asked };
  };
  const guid = { body: { result: "5a80f1b2c3d4" } };

  test("gets the constructor's arguments and the licence, and is asked for the result", async () => {
    const pending = { body: { result: "Pending in queue" } };
    const { problem, asked } = await says([guid, pending, { body: { result: "Pass - Verified" } }]);
    expect(problem).toBeNull();
    const form = new URLSearchParams(asked[0]?.body);
    expect(Object.fromEntries(form)).toMatchObject({
      ...{ contractaddress: AT, contractname: `${FILE}:HousePool`, licenseType: "14" },
      ...{ compilerversion: "v0.8.28+commit.7893614a", constructorArguments: "00ff" },
      codeformat: "solidity-standard-json-input",
    });
    const url = new URL(asked[1]?.url ?? "");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      ...{ chain_id: "4663", action: "checkverifystatus", guid: "5a80f1b2c3d4" },
    });
  });

  test("third-party code keeps its own licence there", async () => {
    const { asked } = await says([guid, { body: { result: "Pass - Verified" } }], "MIT");
    expect(new URLSearchParams(asked[0]?.body).get("licenseType")).toBe("3");
  });

  test("no message has the key", async () => {
    const refusal = { status: 401, body: { message: `Invalid key ${KEY}` } };
    const { problem } = await says([refusal]);
    expect(problem).toBe("it answers 401: Invalid key <key>");
    expect((await says([guid, { body: { result: "Fail - Unable to verify" } }])).problem).toBe(
      "Fail - Unable to verify",
    );
    const broken = explorer("https://explorer.example.org", KEY, async () => {
      throw new Error(`cannot reach https://explorer.example.org?apikey=${KEY}`);
    });
    expect(await broken.publish(request())).toBe("it answers 0: no answer");
  });
});

test("one refusal holds back no other contract and no other service", async () => {
  const lines: string[] = [];
  const other = { ...request(), name: "FeeRouter" };
  const open = await publishAll(
    [request(), other],
    [
      { name: "A", publish: async ({ name }) => (name === "HousePool" ? "refused" : null) },
      { name: "B", publish: () => Promise.reject(new Error("https://b.example.org?apikey=x")) },
    ],
    (line) => lines.push(line),
  );
  expect(open).toBe(3);
  expect(lines[0]).toBe(`NOT YET A: HousePool ${AT}: refused`);
  expect(lines[1]).toBe(`ok      A: FeeRouter ${AT}`);
  expect(lines[2]).toEndWith(": no answer");
  expect(lines).toHaveLength(4);
});

test("the command sends only when it is told to", () => {
  expect(parseVerify([])).toEqual({ send: false, manifest: undefined });
  expect(parseVerify(["--manifest", "m.json"])).toEqual({ send: false, manifest: "m.json" });
  expect(parseVerify(["--send", "--manifest", "m.json"])).toEqual({
    send: true,
    manifest: "m.json",
  });
  for (const wrong of [
    ["--publish"],
    ["--send", "--send"],
    ["--manifest"],
    ["--manifest", "a", "b"],
  ])
    expect(parseVerify(wrong)).toContain("usage");
});
