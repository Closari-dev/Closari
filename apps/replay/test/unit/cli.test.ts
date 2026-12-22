import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verify } from "../../src/cli.ts";

setDefaultTimeout(60_000); // each run starts a process

const run = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts"), ...args]);
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

describe("bun run replay", () => {
  test("verify checks one dataset or all of them", () => {
    const out = "synthetic: ok, 35 token-days\n";
    expect(run("verify", "synthetic")).toEqual({ code: 0, out, err: "" });
    expect(run("verify").out).toContain(out);
  });

  test("verify without an id fails when there is no dataset at all", () => {
    const empty = mkdtempSync(join(tmpdir(), "closari-replay-"));
    const said = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(verify(undefined, empty)).toBe(1);
      expect(verify(undefined, join(empty, "not-there"))).toBe(1);
      expect(said.mock.calls).toEqual([
        ["there is no dataset in replay/datasets"],
        ["there is no dataset in replay/datasets"],
      ]);
    } finally {
      said.mockRestore();
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("a dataset that is not there fails", () => {
    expect(run("verify", "2020-01-01")).toEqual({
      code: 1,
      out: "2020-01-01: manifest.json: missing\n",
      err: "",
    });
  });

  test("no step runs on a dataset that does not verify", () => {
    for (const step of ["run", "reference", "prepare", "logic", "compare"])
      expect(run(step, "2020-01-01")).toEqual({
        code: 1,
        out: "2020-01-01: manifest.json: missing\n",
        err: "",
      });
  });

  test("an unknown command prints the usage and fails", () => {
    for (const args of [
      [],
      ["settle"],
      ["generate", "x"],
      ["run"],
      ["compare", "synthetic", "b"],
    ]) {
      const { code, err } = run(...args);
      expect(code).toBe(1);
      expect(err).toContain("usage: bun run replay");
    }
  });
});
