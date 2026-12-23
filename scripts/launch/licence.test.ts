import { describe, expect, test } from "bun:test";
import { licenceHeaders, licenceProblem, licenceText, readFrozen, sourcesHash } from "./licence.ts";
import { CONTRACTS_DIR } from "./predict.ts";
import { exampleJson } from "./testing.ts";

describe("the licence of the contracts", () => {
  test("stands in every file but third-party code, and in the manifest's example", () => {
    const headers = licenceHeaders();
    expect(headers.size).toBeGreaterThan(100);
    expect(licenceProblem("BUSL-1.1", headers, licenceText())).toBeNull();
    expect(
      [...headers]
        .filter(([, h]) => h === "MIT")
        .map(([file]) => file)
        .sort(),
    ).toEqual([
      "src/vendor/chainlink/AggregatorV3Interface.sol",
      "src/vendor/permit2/IEIP712.sol",
      "src/vendor/permit2/ISignatureTransfer.sol",
    ]);
    expect(exampleJson().signoffs.licence.spdx).toBe("BUSL-1.1");
  });

  test("is refused with another header, none, or an open term", () => {
    const at = (header: string | null, text = "") =>
      licenceProblem("BUSL-1.1", new Map([["src/A.sol", header]]), text);
    expect(at("BUSL-1.1")).toBeNull();
    for (const other of ["UNLICENSED", "MIT", null])
      expect(at(other)).toContain("1 files do not say BUSL-1.1, such as contracts/src/A.sol");
    expect(at("BUSL-1.1", "Licensor: REPLACE")).toContain("still open");
  });

  test("has every parameter that its text asks for", () => {
    const text = licenceText();
    for (const line of [
      /^Licensor: +Closari$/m,
      /^Licensed Work: +Closari contracts, 2026/m,
      /^Additional Use Grant: You may make production use/m,
      /^Change Date: +2030-12-27$/m,
      /^Change License: +MIT$/m,
    ])
      expect(text).toMatch(line);
  });

  test("changed nothing but the first line of the reviewed sources", () => {
    const { tree, sourcesSha256, history } = readFrozen();
    expect(sourcesHash()).toBe(sourcesSha256);
    const git = Bun.spawnSync(["git", "rev-parse", "HEAD:contracts/src"], {
      cwd: `${CONTRACTS_DIR}/..`,
    });
    expect(git.stdout.toString().trim()).toBe(tree);
    // The newest entry says why these are the frozen sources.
    expect(history.at(-1)?.tree).toBe(tree);
  });
});
