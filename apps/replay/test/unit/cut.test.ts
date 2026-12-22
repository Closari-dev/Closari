import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cut } from "../../src/cut.ts";
import { readDataset, verifyDataset, writeDataset } from "../../src/dataset.ts";
import { replay } from "../../src/reference.ts";
import type { Dataset } from "../../src/types.ts";

const at = (id: string) => join(import.meta.dir, "../../../../replay/datasets", id);
function verdict(d: Dataset) {
  const dir = mkdtempSync(join(tmpdir(), "closari-cut-"));
  try {
    writeDataset(dir, d);
    return verifyDataset(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("cut", () => {
  test("the newest day of the real sample is a dataset of its own, with the edges of its walk", () => {
    const d = readDataset(at("sample"));
    const c = cut(d, ["NVDA"], 1);
    expect(verdict(c)).toEqual({ errors: [], tokenDays: 1 });
    expect(c.blocks.map((b) => b.iso)).toEqual(["2026-12-02"]);
    const [walk] = c.manifest.walked?.NVDA ?? [];
    const [whole] = d.manifest.walked?.NVDA ?? [];
    expect(walk?.rounds?.[1]).toBe(whole?.rounds?.[1] as number); // the same last round
    expect(walk?.rounds?.[0]).toBeGreaterThan(whole?.rounds?.[0] ?? 0);
    expect(walk?.after).toBe(whole?.after as number);
    // The whole sample again, as it is.
    expect(cut(d, ["NVDA"], 2)).toEqual(d);
  });

  test("stocks with several phases, and only the days asked for", () => {
    const d = readDataset(at("synthetic"));
    const c = cut(d, ["SYNB", "SYNC"], 4);
    expect(verdict(c)).toEqual({ errors: [], tokenDays: 8 });
    // Dec 3 opened a phase of SYNB and of SYNC, and the older ones keep their opening rounds.
    const same = (x: Dataset) =>
      replay(x)
        .filter((r) => r.ticker !== "SYNA" && r.iso >= "2026-12-02")
        .map((r) => JSON.stringify(r));
    expect(same(c)).toEqual(same(d));
  });
});
