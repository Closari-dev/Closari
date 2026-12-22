import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { settlement } from "@closari/core";
import { readDataset, renderDataset, verifyDataset, writeDataset } from "../../src/dataset.ts";
import type { Dataset, DayBlocks } from "../../src/types.ts";
import { sessionsForWindow, windowEnding } from "../../src/window.ts";

setDefaultTimeout(60_000); // these tests write many small files, which is slow on a busy disk

const { roundIdOf } = settlement;
// Bells at 21:00 UTC: Monday 2026-11-16, Tuesday 11-17, Wednesday 11-18.
const MON = 1_794_862_800;
const TUE = MON + 86_400;
const WED = TUE + 86_400;

const round = (phase: bigint, n: bigint, answer: bigint, updatedAt: number): settlement.Round => ({
  roundId: roundIdOf(phase, n),
  answer,
  startedAt: updatedAt - 12,
  updatedAt,
});

/** Two days of one ticker: small enough to check by eye. */
function tiny(): Dataset {
  const one = 10n ** 18n;
  const state = { uiMultiplier: one, newUIMultiplier: one, effectiveAt: 0n, oraclePaused: false };
  return {
    manifest: {
      format: 1,
      window: { end: "2026-11-18", days: 2, roundsFrom: 1_794_493_800 },
      tickers: [{ ticker: "AAA", tickPrice8: "50000000", tieBandBps: 50 }],
      sources: { sessions: "s", chainlink: "c", tokens: "t", blocks: "b" },
      collectorVersion: "test",
      rpcKind: "none",
    },
    sessions: sessionsForWindow(windowEnding("2026-11-18", 2)),
    blocks: [
      {
        iso: "2026-11-17",
        listing: { ts: MON + 360, block: 100 },
        settlement: { ts: TUE + 301, block: 200 },
      },
      {
        iso: "2026-11-18",
        listing: { ts: TUE + 360, block: 201 },
        settlement: { ts: WED + 301, block: 300 },
      },
    ],
    rounds: {
      AAA: [
        round(1n, 1n, 10_000_000_000n, 1_783_000_000), // the opening round, long before the window
        round(1n, 700n, 10_100_000_000n, MON - 500),
        round(1n, 701n, 10_200_000_000n, TUE - 500),
        round(1n, 702n, 10_300_000_000n, TUE + 900),
        round(2n, 1n, 10_250_000_000n, TUE + 800),
        round(2n, 2n, -5n, WED - 500),
      ],
    },
    tokens: {
      AAA: [
        { iso: "2026-11-17", listing: state, settlement: "unknown" },
        { iso: "2026-11-18", listing: "unknown", settlement: { ...state, oraclePaused: true } },
      ],
    },
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "closari-replay-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("dataset files", () => {
  test("a dataset reads back as it was written, and verifies", () => {
    writeDataset(dir, tiny());
    const read = readDataset(dir);
    expect(read).toEqual(tiny());
    const good = { errors: [], tokenDays: 2 };
    expect(verifyDataset(dir)).toEqual(good);
    expect(verifyDataset(`${dir}/`)).toEqual(good);
    const { files } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(Object.keys(files)).toEqual([
      "blocks.json",
      "chainlink/AAA.jsonl",
      "sessions.json",
      "tokens/AAA.jsonl",
    ]);
  });

  test("bigints are decimal strings, one round per line, with a newline at the end", () => {
    const text = renderDataset(tiny()).get("chainlink/AAA.jsonl") as string;
    // (1 << 64) | 700 = 18446744073709551616 + 700.
    expect(text.split("\n")[1]).toBe(
      '{"roundId":"18446744073709552316","answer":"10100000000","startedAt":1794862288,"updatedAt":1794862300}',
    );
    expect(text.split("\n")).toHaveLength(7);
    expect(text.endsWith("\n")).toBe(true);
  });

  test("a value that is not a plain decimal string is refused, not guessed", () => {
    for (const bad of ['"0x10"', '""', "10100000000", '"1.5"']) {
      writeDataset(dir, tiny());
      alter("chainlink/AAA.jsonl", '"10100000000"', bad);
      expect(() => readDataset(dir)).toThrow("chainlink/AAA.jsonl:2: answer");
    }
  });

  test("a file whose last line was cut off is refused", () => {
    writeDataset(dir, tiny());
    alter("chainlink/AAA.jsonl", ',"updatedAt":1795035100}\n', "");
    expect(() => readDataset(dir)).toThrow("chainlink/AAA.jsonl: the last line is cut off");
  });
});

/** Rewrites one file on disk and leaves the manifest's hashes as they are. */
function alter(file: string, from: string, to: string): void {
  const text = readFileSync(join(dir, file), "utf8");
  expect(text).toContain(from);
  writeFileSync(join(dir, file), text.replace(from, to));
}

/** The errors of a dataset that was already wrong when its hashes were taken. */
function errorsOf(change: (d: Dataset) => void): string[] {
  const d = tiny();
  change(d);
  writeDataset(dir, d);
  return verifyDataset(dir).errors;
}

describe("verifyDataset: files", () => {
  test("one changed value in any file fails its hash", () => {
    for (const [file, from, to] of [
      ["chainlink/AAA.jsonl", "10100000000", "10100000001"],
      ["tokens/AAA.jsonl", '"oraclePaused":true', '"oraclePaused":false'],
      ["blocks.json", '"block":300', '"block":301'],
      ["sessions.json", '"listed":false', '"listed":true'],
    ] as const) {
      writeDataset(dir, tiny());
      alter(file, from, to);
      expect(verifyDataset(dir).errors).toContain(`${file}: sha256 differs from the manifest`);
    }
  });

  test("a missing file, a file the manifest does not list, a missing manifest", () => {
    writeDataset(dir, tiny());
    writeFileSync(join(dir, "tokens/BBB.jsonl"), "");
    expect(verifyDataset(dir).errors).toEqual(["tokens/BBB.jsonl: not in the manifest"]);
    rmSync(join(dir, "tokens/BBB.jsonl"));
    rmSync(join(dir, "tokens/AAA.jsonl"));
    expect(verifyDataset(dir).errors).toEqual(["tokens/AAA.jsonl: missing"]);
    rmSync(join(dir, "manifest.json"));
    expect(verifyDataset(dir)).toEqual({ errors: ["manifest.json: missing"], tokenDays: 0 });
  });

  test("a manifest that leaves out one of the files its tickers need", () => {
    writeDataset(dir, tiny());
    const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    delete m.files["tokens/AAA.jsonl"];
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
    rmSync(join(dir, "tokens/AAA.jsonl"));
    expect(verifyDataset(dir).errors).toEqual(["tokens/AAA.jsonl: not in the manifest"]);
  });

  test("another format number", () => {
    writeDataset(dir, tiny());
    alter("manifest.json", '"format": 1', '"format": 2');
    expect(verifyDataset(dir).errors).toEqual(["manifest.json: format 2, this code reads 1"]);
  });
});

/** The errors after a change to the manifest alone. Every other file is there and matches its hash. */
function errorsWith(change: (m: Record<string, unknown>) => void): string[] {
  writeDataset(dir, tiny());
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  change(m);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
  return verifyDataset(dir).errors;
}

describe("verifyDataset: the manifest, which no hash covers", () => {
  const AAA = { ticker: "AAA", tickPrice8: "50000000", tieBandBps: 50 };
  const tickers = (...list: unknown[]) =>
    errorsWith((m) => {
      m.tickers = list;
    });

  test("no tickers", () => {
    const refused = ["manifest.json: tickers must be a list with at least one ticker"];
    expect(tickers()).toEqual(refused);
    expect(errorsWith((m) => delete m.tickers)).toEqual(refused);
  });

  test("a ticker listed twice", () => {
    expect(tickers(AAA, AAA)).toEqual(["manifest.json: AAA is listed twice"]);
  });

  test("a ticker with a name that is not one to six capital letters", () => {
    for (const ticker of ["", "aaa", "../AAA", "AAA/B", "TOOLONG", 7, undefined])
      expect(tickers(AAA, { ...AAA, ticker })).toEqual([
        `manifest.json: ${ticker} is not a ticker of one to six capital letters`,
      ]);
  });

  test("a tick that is not a positive decimal string", () => {
    for (const tickPrice8 of [undefined, "0", "-50000000", "", "0.5", 50_000_000])
      expect(tickers({ ...AAA, tickPrice8 })).toEqual([
        "manifest.json: AAA needs a positive tickPrice8",
      ]);
  });

  test("a tie band outside the contract's limits of 25 to 200", () => {
    for (const tieBandBps of [undefined, 24, 201, 5_000, 50.5, "50"])
      expect(tickers({ ...AAA, tieBandBps })).toEqual([
        "manifest.json: AAA needs a tieBandBps from 25 to 200",
      ]);
    for (const tieBandBps of [25, 200]) expect(tickers({ ...AAA, tieBandBps })).toEqual([]);
  });

  test("a window that is missing or malformed", () => {
    const window = { end: "2026-11-18", days: 2, roundsFrom: 1_794_493_800 };
    for (const bad of [
      undefined,
      null,
      { ...window, end: "18 Nov 2026" },
      { ...window, days: 0 },
      { ...window, days: 1.5 },
      { ...window, days: "2" },
      { ...window, roundsFrom: undefined },
      { ...window, roundsFrom: 0 },
    ])
      expect(errorsWith((m) => Object.assign(m, { window: bad }))).toEqual([
        "manifest.json: window needs an end date, a number of days and roundsFrom",
      ]);
  });

  test("a source, a version or an RPC kind that is missing or malformed", () => {
    for (const name of ["sessions", "chainlink", "tokens", "blocks"])
      for (const text of [undefined, "", " ", 5]) {
        const sources = { sessions: "s", chainlink: "c", tokens: "t", blocks: "b", [name]: text };
        expect(errorsWith((m) => Object.assign(m, { sources }))).toEqual([
          `manifest.json: sources does not say where ${name} came from`,
        ]);
      }
    for (const collectorVersion of [undefined, "", 1])
      expect(errorsWith((m) => Object.assign(m, { collectorVersion }))).toEqual([
        "manifest.json: collectorVersion is missing",
      ]);
    for (const rpcKind of [undefined, "", "https"])
      expect(errorsWith((m) => Object.assign(m, { rpcKind }))).toEqual([
        "manifest.json: rpcKind must be none, current or archive",
      ]);
  });

  test("a file entry that is not a plain path inside the dataset", () => {
    // Each of these is there, with the right hash.
    const outside = join(dir, "..", `${basename(dir)}-outside.json`);
    writeFileSync(outside, "{}");
    try {
      const hash = new Bun.CryptoHasher("sha256").update("{}").digest("hex");
      const up = `../${basename(outside)}`;
      for (const path of [
        up,
        `tokens/../${up}`,
        up.replaceAll("/", "\\"),
        outside,
        outside.replaceAll("\\", "/"),
      ])
        expect(errorsWith((m) => Object.assign(m.files as object, { [path]: hash }))).toEqual([
          `manifest.json: ${path} is not a path inside the dataset`,
        ]);
    } finally {
      rmSync(outside, { force: true });
    }
  });

  test("no list of files", () => {
    for (const files of [undefined, null])
      expect(errorsWith((m) => Object.assign(m, { files }))).toEqual([
        "manifest.json: files is missing",
      ]);
  });
});

describe("verifyDataset: contents that were already wrong when the hashes were taken", () => {
  const aaa = (d: Dataset) => d.rounds.AAA as settlement.Round[];
  const blocks = (d: Dataset, i: number) => d.blocks[i] as DayBlocks;

  test("a round missing inside the window", () => {
    expect(errorsOf((d) => aaa(d).splice(2, 1))).toEqual([
      "chainlink/AAA.jsonl: phase 1 jumps from round 700 to 702",
    ]);
  });

  test("ids may jump after an opening round only when it is older than the dataset", () => {
    expect(errorsOf((d) => aaa(d).splice(5, 1, round(2n, 3n, 5n, WED - 500)))).toEqual([
      "chainlink/AAA.jsonl: phase 2 jumps from round 1 to 3",
    ]);
  });

  test("a phase without its opening round, and a phase that is missing", () => {
    expect(errorsOf((d) => aaa(d).splice(0, 1))).toEqual([
      "chainlink/AAA.jsonl: phase 1 starts at round 700, not at its opening round",
    ]);
    expect(errorsOf((d) => aaa(d).splice(0, 4))).toEqual([
      "chainlink/AAA.jsonl: phase 2 follows phase 0",
    ]);
  });

  test("rounds out of order", () => {
    expect(errorsOf((d) => aaa(d).splice(1, 0, round(1n, 700n, 5n, MON - 600)))).toEqual([
      "chainlink/AAA.jsonl: phase 1 jumps from round 700 to 700",
    ]);
    expect(errorsOf((d) => aaa(d).splice(3, 1, round(1n, 702n, 5n, TUE - 501)))).toEqual([
      "chainlink/AAA.jsonl: phase 1 round 702 is older than round 701",
    ]);
  });

  test("a feed with no rounds", () => {
    expect(errorsOf((d) => aaa(d).splice(0))).toEqual(["chainlink/AAA.jsonl: no rounds"]);
  });

  test("sessions that differ from the calendar", () => {
    expect(errorsOf((d) => d.sessions.pop())).toEqual([
      "sessions.json: differs from the calendar for this window",
    ]);
  });

  test("a window that ends on a day without markets, or whose rounds start too late", () => {
    const window = (change: Partial<Dataset["manifest"]["window"]>) =>
      errorsOf((d) => Object.assign(d.manifest.window, change));
    expect(window({ end: "2026-11-22" })).toEqual([
      "manifest.json: a window cannot end on 2026-11-22",
    ]);
    expect(window({ roundsFrom: 1_794_493_801 })).toEqual([
      "manifest.json: roundsFrom is later than the earliest session",
    ]);
  });

  test("a listed day without its token line or its blocks", () => {
    expect(errorsOf((d) => d.tokens.AAA?.pop())).toEqual([
      "tokens/AAA.jsonl: needs one line for each listed day, in order",
    ]);
    expect(errorsOf((d) => d.blocks.reverse())).toEqual([
      "blocks.json: needs one entry for each listed day, in order",
    ]);
  });

  test("a missed token-day has no token line, and must name a ticker and a listed day", () => {
    const missed = (iso: string, ticker = "AAA", drop = true) =>
      errorsOf((d) => {
        d.manifest.missed = [{ ticker, iso }];
        if (drop) d.tokens.AAA?.pop();
      });
    expect(missed("2026-11-18")).toEqual([]);
    expect(missed("2026-11-18", "AAA", false)).toEqual([
      "tokens/AAA.jsonl: needs one line for each listed day, in order",
    ]);
    expect(missed("2026-11-16", "AAA", false)).toEqual([
      "manifest.json: missed names AAA 2026-11-16, which is not a token-day of this dataset",
    ]);
    expect(missed("2026-11-18", "BBB", false)).toEqual([
      "manifest.json: missed names BBB 2026-11-18, which is not a token-day of this dataset",
    ]);
  });

  test("a ticker without a single token-day", () => {
    const none = (d: Dataset) => {
      d.manifest.missed = ["2026-11-17", "2026-11-18"].map((iso) => ({ ticker: "AAA", iso }));
      d.tokens.AAA = [];
    };
    expect(errorsOf(none)).toEqual(["manifest.json: AAA has no token-day to replay"]);
  });

  test("a missed token-day in collected data", () => {
    const missedOne = (rpcKind: Dataset["manifest"]["rpcKind"]) =>
      errorsOf((d) => {
        d.manifest.rpcKind = rpcKind;
        const [aaa] = d.manifest.tickers;
        if (aaa) Object.assign(aaa, { token: `0x${"1".repeat(40)}`, feed: `0x${"2".repeat(40)}` });
        d.manifest.missed = [{ ticker: "AAA", iso: "2026-11-18" }];
        d.tokens.AAA?.pop();
      });
    const refused = ["manifest.json: only synthetic data can have missed token-days"];
    expect(missedOne("current")).toEqual(refused);
    expect(missedOne("archive")).toEqual(refused);
    expect(missedOne("none")).toEqual([]);
  });

  test("token-days are counted for each ticker, without the missed ones", () => {
    const d = tiny();
    d.manifest.tickers.push({ ticker: "BBB", tickPrice8: "50000000", tieBandBps: 50 });
    d.manifest.missed = [{ ticker: "BBB", iso: "2026-11-18" }];
    d.rounds.BBB = aaa(d);
    d.tokens.BBB = (d.tokens.AAA ?? []).slice(0, 1);
    writeDataset(dir, d);
    expect(verifyDataset(dir)).toEqual({ errors: [], tokenDays: 3 });
  });

  test("a settling block outside closeTs + 301 to closeTs + 7,200", () => {
    const settlesAt = (s: number) =>
      errorsOf((d) => {
        blocks(d, 1).settlement.ts = WED + s;
      });
    const refused = ["blocks.json: 2026-11-18 settles outside its settle window"];
    expect(settlesAt(300)).toEqual(refused);
    expect(settlesAt(301)).toEqual([]);
    expect(settlesAt(7_200)).toEqual([]);
    expect(settlesAt(7_201)).toEqual(refused);
  });

  test("a listing before the previous session's bell, or in the last hour before its own open", () => {
    const listedAt = (ts: number) =>
      errorsOf((d) => {
        blocks(d, 0).listing.ts = ts;
      });
    const refused = ["blocks.json: 2026-11-17 is listed outside its listing time"];
    expect(listedAt(MON - 1)).toEqual(refused);
    expect(listedAt(MON)).toEqual([]);
    // Tuesday opens at 14:30 UTC, 6.5 hours before its bell. The factory refuses a listing from one hour before that on.
    expect(listedAt(TUE - 23_400 - 3_601)).toEqual([]);
    expect(listedAt(TUE - 23_400 - 3_600)).toEqual(refused);
  });

  test("block numbers that do not rise with time", () => {
    const change = (d: Dataset) => {
      blocks(d, 1).listing.block = 200;
    };
    expect(errorsOf(change)).toEqual([
      "blocks.json: 2026-11-18 has block numbers that do not rise with time",
    ]);
  });
});
