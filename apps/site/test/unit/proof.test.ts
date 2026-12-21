import { describe, expect, test } from "bun:test";
import type { proof } from "@closari/core";
import type { PublicClient } from "viem";
import type { Envelope, Settlement, Status } from "../../src/live/api/types.ts";
import {
  afterText,
  ageText,
  type BrowserCheck,
  browserRun,
  CHAIN_NOTE,
  CHAIN_SKIPPED_TEXT,
  CHAIN_UNREAD_NOTE,
  CHAIN_VOID_NOTE,
  type CheckRun,
  chainChecksRan,
  chainNote,
  checkInBrowser,
  disagreement,
  guardRows,
  LEVEL_TEXT,
  levelHeading,
  levelText,
  OFFLINE_NOTE,
  proofCell,
  RECOMPUTE_CELL,
  recomputeCell,
  recomputeText,
  roundIdText,
  tieZonesText,
  voidPricesText,
  voidText,
  winnerLabel,
} from "../../src/live/proof.ts";
import statusFixture from "../fixtures/api/status.json" with { type: "json" };
import fixture from "../fixtures/settlement.json" with { type: "json" };

const clone = (): Settlement => structuredClone(fixture) as unknown as Settlement;
type Tuple = readonly [bigint, bigint, bigint, bigint, bigint];

/** A client that answers the fixture's feed from a table of rounds, as core's viemChainReader reads it (viem's
 *  decoded tuples). An unknown round answers zeros, as an OCR aggregator does. */
function fakeClient(
  b: Settlement,
  o: {
    code?: string;
    fail?: boolean;
    nextAt?: number;
    readsFail?: boolean;
    nextFails?: boolean;
  } = {},
) {
  const r = b.close.round;
  const after = b.close.after;
  if (!r || after?.kind !== "next")
    throw new Error("the fixture has a close round and a next round");
  const nextAt = BigInt(o.nextAt ?? after.updatedAt);
  const rounds = new Map<bigint, Tuple>([
    [
      BigInt(r.roundId),
      [
        BigInt(r.roundId),
        BigInt(r.answer),
        BigInt(r.startedAt),
        BigInt(r.updatedAt),
        BigInt(r.roundId),
      ],
    ],
    [
      BigInt(after.roundId),
      [BigInt(after.roundId), BigInt(r.answer), nextAt, nextAt, BigInt(after.roundId)],
    ],
  ]);
  const latest = BigInt(after.roundId);
  return {
    getCode: async () => {
      if (o.fail) throw new Error("network down");
      return o.code ?? "0x6080";
    },
    getBlockNumber: async () => 1_300n,
    readContract: async (c: { functionName: string; args?: readonly unknown[] }) => {
      // A transport failure (not a revert): core's reader rethrows it and the verifier leaves the check unrun.
      if (o.readsFail) throw new Error("fetch failed: https://rpc.example.test/key-123");
      if (c.functionName === "latestRoundData") return rounds.get(latest);
      const id = c.args?.[0] as bigint;
      if (o.nextFails && id === latest)
        throw new Error("fetch failed: https://rpc.example.test/key-123");
      return rounds.get(id) ?? ([id, 0n, 0n, 0n, id] as const);
    },
  } as unknown as PublicClient;
}

describe("checkInBrowser", () => {
  test("on the record alone the fixture is level 1 and every outcome recomputes", async () => {
    const c = await checkInBrowser(clone(), null);
    expect([c.offline.level, c.offline.ok, c.offline.recomputeOk, c.offline.rpc]).toEqual([
      1,
      true,
      true,
      "none",
    ]);
    expect(c.offline.markets.map((m) => m.matches)).toEqual([true, true]);
    expect(c.offline.checks).toContainEqual(["close.round", true]);
    expect([c.chain, c.skipped]).toEqual([null, null]);
  });

  test("through the site's client the same record reaches level 2", async () => {
    const b = clone();
    const c = await checkInBrowser(b, fakeClient(b));
    expect(c.offline.level).toBe(1);
    expect([c.chain?.level, c.chain?.ok, c.chain?.rpc]).toEqual([2, true, "current"]);
    expect(c.chain?.checks).toContainEqual(["chain.round", true]);
  });

  test("level 2: the chain run read the feed, and says so", async () => {
    const b = clone();
    const c = await checkInBrowser(b, fakeClient(b));
    expect(c.chain && chainChecksRan(c.chain)).toBe(true);
    expect(c.chain && chainNote(c.chain)).toBe(CHAIN_NOTE);
    expect(browserRun(c)).toBe(c.chain as CheckRun);
  });

  test("every feed read fails: no claim of a read, level 1, and no disagreement with a level-2 API", async () => {
    const b = clone();
    const c = await checkInBrowser(b, fakeClient(b, { readsFail: true }));
    const chain = c.chain as CheckRun;
    expect([chain.level, chain.ok, chain.rpc, chainChecksRan(chain)]).toEqual([
      1,
      true,
      "current",
      false,
    ]);
    expect(chainNote(chain)).toBe(CHAIN_UNREAD_NOTE);
    expect(chain.notes.join(" ")).toContain("could not be read");
    expect(chain.notes.join(" ")).not.toMatch(/https?:\/\//);
    expect(browserRun(c)).toBe(c.offline);
    const api = {
      ...(b.verification as proof.Verification),
      level: 2 as const,
      rpc: "current" as const,
    };
    expect(disagreement(api, c)).toBeNull();
  });

  test("one feed read fails: the note says part of the feed was unread, never that the whole read failed", async () => {
    const b = clone();
    const c = await checkInBrowser(b, fakeClient(b, { nextFails: true }));
    const chain = c.chain as CheckRun;
    // The close round was read; the round after it was not.
    expect(chain.checks.some(([k]) => k === "chain.round")).toBe(true);
    expect(chainChecksRan(chain)).toBe(false);
    expect(chainNote(chain)).toBe(CHAIN_UNREAD_NOTE);
    expect(CHAIN_UNREAD_NOTE).toContain("could not read part of the Chainlink feed");
    expect(browserRun(c)).toBe(c.offline);
  });

  test("an expired day: nothing to read, so the chain run is skipped and says why", async () => {
    const b = clone();
    b.close = {
      ...b.close,
      finalKind: "expired",
      dayVoid: "NO_PRICE",
      price8: "0",
      round: null,
      after: null,
      guards: null,
      latestRoundIdAtSettle: null,
    };
    b.markets = b.markets.map((m) => ({
      ...m,
      state: "VOIDED",
      winner: null,
      voidReason: "NO_PRICE",
      settlePrice8: null,
      recomputed: null,
    }));
    const c = await checkInBrowser(b, fakeClient(clone()));
    expect([c.offline.level, c.offline.ok]).toEqual([1, true]);
    expect([c.chain, c.skipped]).toEqual([null, "expired"]);
  });

  test("a record that fails on the record alone is never read from the feed", async () => {
    const b = clone();
    b.close.price8 = (BigInt(b.close.price8) + 1n).toString();
    const c = await checkInBrowser(b, fakeClient(b));
    expect(c.offline.level).toBe(0);
    expect([c.chain, c.skipped]).toEqual([null, "belowLevel1"]);
  });

  test("a feed whose next round is at or before the bell fails the chain check", async () => {
    const b = clone();
    const c = await checkInBrowser(b, fakeClient(b, { nextAt: b.closeTs }));
    expect(c.chain?.ok).toBe(false);
    expect(c.chain?.level).toBe(1);
    expect(c.chain?.checks).toContainEqual(["chain.after", false]);
  });

  test("no contract at the feed, or no answer: the chain run is skipped and said so", async () => {
    const b = clone();
    expect((await checkInBrowser(b, fakeClient(b, { code: "0x" }))).skipped).toBe("noContract");
    const down = await checkInBrowser(b, fakeClient(b, { fail: true }));
    expect([down.chain, down.skipped]).toEqual([null, "unreachable"]);
    expect(down.offline.level).toBe(1);
  });

  test("a close price one unit off fails the price and the recompute", async () => {
    const b = clone();
    b.close.price8 = (BigInt(b.close.price8) + 1n).toString();
    const c = await checkInBrowser(b, null);
    expect([c.offline.ok, c.offline.recomputeOk]).toEqual([false, false]);
    expect(c.offline.checks).toContainEqual(["close.price8", false]);
  });

  test("a settled record without its round evidence is level 0", async () => {
    const b = clone();
    b.close.round = null;
    expect((await checkInBrowser(b, null)).offline.level).toBe(0);
  });
});

describe("wording", () => {
  const overclaim = /proven|guarantee|trustless|secure|safe|verified on-chain|official close/i;
  test("the level sentences are core's (spec §11.5) and claim no more than was checked", () => {
    expect(LEVEL_TEXT[0]).toBe(
      "Not checked. Only the settlement event was read; which Chainlink round was used is not checked.",
    );
    expect(LEVEL_TEXT[1]).toBe(
      "Rule-checked. The round in this record is the last Chainlink round written at or before the bell, its guards pass, and every outcome recomputes. This was checked on the record alone.",
    );
    expect(LEVEL_TEXT[2]).toBe(
      "Rule-checked against the chain. The same round and the round after it were read from the Chainlink feed through this site's network connection.",
    );
    expect(LEVEL_TEXT[3]).toBe(
      "Checked at the settlement block. The feed and the token's state were read as they stood when the day settled.",
    );
    for (const l of [0, 1, 2, 3] as const) expect(levelText(l)).toBe(LEVEL_TEXT[l]);
    for (const s of [
      OFFLINE_NOTE,
      CHAIN_NOTE,
      CHAIN_UNREAD_NOTE,
      CHAIN_VOID_NOTE,
      ...Object.values(CHAIN_SKIPPED_TEXT),
    ])
      expect(s).not.toMatch(overclaim);
    expect(OFFLINE_NOTE).toContain("It read nothing from the chain");
    expect(CHAIN_NOTE).toContain("through this site's network connection");
  });

  test("a failed check reads 'reached level N'", () => {
    expect(levelHeading(2, true)).toBe("Level 2");
    expect(levelHeading(2, false)).toBe("Reached level 2");
  });

  test("recompute lines", () => {
    expect(recomputeText(true)).toBe(
      "Outcome recomputed from the price: matches the on-chain result",
    );
    expect(recomputeText(false)).toBe(
      "Outcome recomputed from the price: differs from the on-chain result",
    );
    expect(recomputeText(null)).toBe("Not final yet");
  });

  test("proof cells name the level, and a failure as such", () => {
    expect(proofCell(0, true)).toBe("Level 0, not checked");
    expect(proofCell(1, true)).toBe("Level 1, rule-checked");
    expect(proofCell(2, true)).toBe("Level 2, checked against the chain");
    expect(proofCell(3, true)).toBe("Level 3, checked at the settlement block");
    expect(proofCell(2, false)).toBe("Level 2, checks did not pass");
    expect(proofCell(2, null)).toBe("Level 2");
    expect(proofCell(null, null)).toBe("Not checked yet");
    expect(recomputeCell(true)).toBe(RECOMPUTE_CELL.match);
    expect(recomputeCell(false)).toBe(RECOMPUTE_CELL.differ);
    expect(recomputeCell(null)).toBe("Not recomputed");
  });

  test("a status settlement row's proof cell reads its verifyOk", () => {
    const rows = (statusFixture as Envelope<Status>).data.settlement;
    expect(rows.map((s) => proofCell(s.proofLevel, s.verifyOk))).toEqual(["Level 0, not checked"]);
    expect(rows.map((s) => s.roundAgeAtBellSec)).toEqual([600]);
  });

  test("void reasons: STALE is named, retired reasons say so", () => {
    expect(voidText("STALE")).toBe("Stale feed");
    expect(voidText("TIE_ZONE")).toBe("Tie zone");
    expect(voidText("CONF_WIDE")).toBe("Confidence too wide (retired)");
    expect(voidText("NO_OPEN")).toBe("No opening price (retired)");
    expect(voidText(null)).toBe("None");
  });

  test("round ids, ages and the round after the close round", () => {
    expect(roundIdText("18446744073709551658", 1)).toBe("18446744073709551658 (phase 1, round 42)");
    expect(ageText(600)).toBe("600 s (10 min)");
    expect(ageText(81_877)).toBe("81,877 s (22.7 h)");
    const b = clone();
    expect(afterText(b.close.after)).toContain("after the bell");
    expect(afterText({ kind: "latest" })).toBe(
      "None yet: the close round was the feed's latest when the day settled",
    );
    expect(afterText({ kind: "phaseEnd", nextPhaseFirst: null })).toContain(
      "the feed moved to a new aggregator",
    );
    expect(afterText(null)).toBe("Not in this record");
  });

  test("guard rows and tie zones come from the record", () => {
    const b = clone();
    const rows = guardRows(b.close.guards, b.tieBandBps);
    expect(rows).toContainEqual(["Tie band", "±0.50% of the settlement price"]);
    expect(rows).toContainEqual(["Corporate action", "None"]);
    expect(rows.find(([k]) => k === "Round age at the bell")?.[1]).toContain("87,300 s");
    expect(guardRows(null, 50)[0]).toEqual(["Guards", "Not in this record"]);
    // A corporate-action day: the oracle stops there and never reads the pause, so it is never shown as checked.
    const corp = guardRows(
      { ...(b.close.guards as proof.Guards), corpAction: true, oraclePaused: null },
      50,
    );
    expect(corp.find(([k]) => k === "Oracle paused")?.[1]).toBe(
      "Not read: the oracle stops at the corporate action",
    );
    expect(tieZonesText([["18706467661", "18894472361"]])).toBe("$187.06 – $188.94");
    expect(tieZonesText([])).toBe("—");
  });

  test("winner labels follow the contract's outcome order", () => {
    expect(winnerLabel("ABOVE", ["18800000000"], 1)).toBe("Yes, above $188.00");
    expect(winnerLabel("ABOVE", ["18800000000"], 0)).toBe("No, below $188.00");
    const edges = ["18600000000", "18900000000", "19200000000"];
    expect(winnerLabel("RANGE", edges, 0)).toBe("< $186.00");
    expect(winnerLabel("RANGE", edges, 2)).toBe("$189.00 – $192.00");
    expect(winnerLabel("RANGE", edges, 3)).toBe("≥ $192.00");
    expect(winnerLabel("RANGE", edges, 7)).toBe("Outcome 8");
  });

  test("void prices are labelled and shown in display order", () => {
    const w = (c: number) => (BigInt(c) * 10n ** 16n).toString();
    expect(voidPricesText("ABOVE", ["18800000000"], [w(30), w(70)])).toBe("Yes 70.0¢ · No 30.0¢");
    const edges = ["18600000000", "18900000000"];
    expect(voidPricesText("RANGE", edges, [w(20), w(50), w(30)])).toBe(
      "< $186.00 20.0¢ · $186.00 – $189.00 50.0¢ · ≥ $189.00 30.0¢",
    );
    expect(voidPricesText("ABOVE", ["18800000000"], [])).toBe("—");
  });
});

describe("disagreement", () => {
  /** The three chain checks set: the feed was read. */
  const READ: [string, boolean][] = [
    ["chain.round", true],
    ["chain.after", true],
    ["chain.phase", true],
  ];
  const run = (o: Partial<CheckRun> = {}): CheckRun => ({
    level: 1,
    ok: true,
    checks: [],
    notes: [],
    recomputeOk: true,
    rpc: "none",
    markets: [],
    ...o,
  });
  const browser = (offline: CheckRun, chain: CheckRun | null = null): BrowserCheck => ({
    offline,
    chain,
    skipped: null,
  });
  const server = (o: Partial<proof.Verification> = {}): proof.Verification => ({
    level: 1,
    ok: true,
    checks: {},
    notes: [],
    recomputeOk: true,
    verifier: "core-chainlink-1",
    rpc: "none",
    verifiedAtBlock: 1,
    ...o,
  });

  test("a browser compares only up to the level it can reach", () => {
    // Offline only: level 1 is all this browser can reach, so an API at level 2 agrees.
    expect(disagreement(server({ level: 2, rpc: "current" }), browser(run()))).toBeNull();
    // A level-3 API against a level-2 browser chain run: level 3 is never run in a browser (C21).
    const chain = run({ level: 2, rpc: "current", checks: READ });
    expect(disagreement(server({ level: 3, rpc: "archive" }), browser(run(), chain))).toBeNull();
  });

  test("different levels within reach", () => {
    const chain = run({ level: 2, rpc: "current", checks: READ });
    expect(disagreement(server(), browser(run(), chain))).toBe(
      "The API reported level 1; this browser reached level 2.",
    );
    // A chain check that ran and failed (not a failed read): a real finding, compared at level 2.
    const failed = run({ level: 1, ok: false, rpc: "current", checks: [["chain.after", false]] });
    expect(disagreement(server({ level: 2, rpc: "current" }), browser(run(), failed))).toBe(
      "The API reported level 2; this browser reached level 1.",
    );
  });

  test("same level, different recompute or overall result", () => {
    expect(disagreement(server({ recomputeOk: false }), browser(run()))).toBe(
      "The API and this browser disagree on the recomputed outcome.",
    );
    expect(disagreement(server({ ok: false }), browser(run()))).toBe(
      "The API and this browser disagree on whether every check passed.",
    );
  });

  test("agreement, or nothing from the API to compare", () => {
    expect(disagreement(server(), browser(run()))).toBeNull();
    expect(disagreement(null, browser(run()))).toBeNull();
  });
});
