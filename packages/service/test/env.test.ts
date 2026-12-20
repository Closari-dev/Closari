import { describe, expect, test } from "bun:test";
import { envReader, ServiceConfigError } from "../src/env.ts";

describe("envReader", () => {
  test("reads values and collects every problem", () => {
    const r = envReader({ A: " 5 ", B: "x", C: "true", D: "12", E: "0x12" });
    expect(r.int("A", 1)).toBe(5);
    expect(r.int("B", 1)).toBe(1);
    expect(r.bool("C", false)).toBe(true);
    expect(r.big("D")).toBe(12n);
    expect(r.req("MISSING")).toBe("");
    r.addr("E", "0x12");
    expect(r.problems).toEqual([
      "B must be an integer ≥ 0",
      "MISSING is required",
      "E must be an address",
    ]);
  });

  test("the error names the service and never a value", () => {
    const e = new ServiceConfigError("indexer", ["DATABASE_URL is required"]);
    expect(e.message).toBe("indexer configuration: DATABASE_URL is required");
    expect(e.name).toBe("ConfigError");
  });
});
