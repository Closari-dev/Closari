import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";

setDefaultTimeout(60_000); // each run starts a process

const run = (...args: string[]) => {
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/cli.ts"), ...args]);
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

describe("bun run replay", () => {
  test("verify checks one dataset or all of them", () => {
    expect(run("verify", "synthetic")).toEqual({ code: 0, out: "synthetic: ok\n", err: "" });
    expect(run("verify").out).toContain("synthetic: ok\n");
  });

  test("a dataset that is not there fails", () => {
    expect(run("verify", "2020-01-01")).toEqual({
      code: 1,
      out: "2020-01-01: manifest.json: missing\n",
      err: "",
    });
  });

  test("an unknown command prints the usage and fails", () => {
    for (const args of [[], ["settle"], ["generate", "x"]]) {
      const { code, err } = run(...args);
      expect(code).toBe(1);
      expect(err).toContain("usage: bun run replay");
    }
  });
});
