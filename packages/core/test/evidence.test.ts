import { describe, expect, test } from "bun:test";
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  getContractError,
  HttpRequestError,
  InternalRpcError,
  InvalidInputRpcError,
  type PublicClient,
  RpcRequestError,
} from "viem";
import { getCallError } from "viem/utils";
import { proof, settlement } from "../src/index.ts";
import {
  CLOSE_TS,
  corpActionBundle,
  expiredBundle,
  FEED,
  FINAL_BLOCK,
  NEXT_ID,
  PRICE8,
  pausedBundle,
  REF8,
  ROUND_ID,
  type StubOptions,
  settledBundle,
  stubReader,
} from "./evidence-fixture.ts";

const LEVEL1 = [
  "bundle.shape",
  "close.round",
  "close.after",
  "close.phase",
  "close.guards",
  "close.price8",
  "close.recompute",
  "markets.tieZones",
  "markets.recompute",
  "markets.settlePrice",
];
type B = proof.Bundle;
const edit = (f: (b: B) => void): B => {
  const b = structuredClone(settledBundle());
  f(b);
  return b;
};

/** The close is the last round of phase 1, and phase 2 opened after the bell. */
const phaseEndBundle = (): B =>
  edit((x) => {
    const opening = settlement.roundIdOf(2n, 1n).toString();
    x.close.after = {
      kind: "phaseEnd",
      nextPhaseFirst: { roundId: opening, updatedAt: CLOSE_TS + 10 },
    };
    x.close.latestRoundIdAtSettle = opening;
  });

describe("round evidence, level 1 (offline)", () => {
  test("a settled day: every rule check passes and the outcomes recompute", async () => {
    const v = await proof.verifyBundle(settledBundle());
    expect(v.level).toBe(1);
    expect(v.ok).toBe(true);
    expect(v.rpc).toBe("none");
    expect(v.verifier).toBe(proof.VERIFIER_VERSION);
    for (const k of LEVEL1) expect(v.checks[k]).toBe(true);
    expect(v.recomputeOk).toBe(true);
    expect(v.close).toEqual({ price8: PRICE8, dayVoid: settlement.VoidReason.NONE });
    expect(v.markets[3]).toMatchObject({ state: "VOIDED", voidReason: "TIE_ZONE", matches: true });
    expect(v.markets[6]).toMatchObject({ state: "VOIDED", voidReason: "TIE_ZONE", matches: true });
    expect(v.markets[0]).toMatchObject({ state: "RESOLVED", winner: 1, matches: true });
  });

  const tampered: [string, string, (b: B) => void][] = [
    [
      "round written after the bell",
      "close.round",
      (b) => {
        const r = b.close.round as proof.EvidenceRound;
        r.updatedAt = CLOSE_TS + 1;
        r.ageAtBellSec = -1;
      },
    ],
    [
      "round answer",
      "close.price8",
      (b) => {
        (b.close.round as proof.EvidenceRound).answer = (PRICE8 + 1n).toString();
      },
    ],
    [
      "next round before the bell",
      "close.after",
      (b) => {
        b.close.after = { kind: "next", roundId: NEXT_ID.toString(), updatedAt: CLOSE_TS };
      },
    ],
    [
      "phase evidence",
      "close.phase",
      (b) => {
        b.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 1n).toString();
      },
    ],
    [
      "guard value",
      "close.guards",
      (b) => {
        (b.close.guards as proof.Guards).ageSec = 61;
      },
    ],
    [
      "band",
      "markets.tieZones",
      (b) => {
        b.tieBandBps = 100;
      },
    ],
    [
      "edge",
      "markets.tieZones",
      (b) => {
        (b.markets[0] as proof.BundleMarket).edges8 = ["17900000000"];
      },
    ],
    [
      "day void",
      "close.recompute",
      (b) => {
        b.close.dayVoid = "STALE";
      },
    ],
    [
      "winner",
      "markets.recompute",
      (b) => {
        (b.markets[0] as proof.BundleMarket).winner = 0;
      },
    ],
    [
      "market settle price",
      "markets.settlePrice",
      (b) => {
        (b.markets[0] as proof.BundleMarket).settlePrice8 = (PRICE8 - 1n).toString();
      },
    ],
  ];
  for (const [what, check, f] of tampered)
    test(`a tampered ${what} fails ${check}`, async () => {
      const v = await proof.verifyBundle(edit(f));
      expect(v.checks[check]).toBe(false);
      expect(v.ok).toBe(false);
      expect(v.level).toBe(0);
    });

  test("a market settle price that is not the close is a recompute mismatch; a market with none is fine", async () => {
    const off = await proof.verifyBundle(
      edit((b) => {
        (b.markets[0] as proof.BundleMarket).settlePrice8 = (PRICE8 + 1n).toString();
      }),
    );
    expect([off.level, off.ok, off.recomputeOk]).toEqual([0, false, false]);
    const none = await proof.verifyBundle(
      edit((b) => {
        for (const m of b.markets) m.settlePrice8 = null;
      }),
    );
    expect([none.level, none.ok, none.checks["markets.settlePrice"]]).toEqual([1, true, true]);
    expect(
      (
        await proof.verifyBundle(
          edit((b) => {
            (b.markets[0] as proof.BundleMarket).settlePrice8 = "1.5";
          }),
        )
      ).checks["bundle.shape"],
    ).toBe(false);
  });

  test("a corporate-action day: the pause is unverified (null), never presented as checked", async () => {
    const b = corpActionBundle();
    const v = await proof.verifyBundle(b);
    expect([v.level, v.ok, v.recomputeOk]).toEqual([1, true, true]);
    expect(v.close.dayVoid).toBe(settlement.VoidReason.CORP_ACTION);
    expect(v.notes.join(" ")).toContain("oraclePaused was not checked");
    // null is only allowed when the corporate-action guard fired.
    const bad = structuredClone(settledBundle());
    (bad.close.guards as proof.Guards).oraclePaused = null;
    expect((await proof.verifyBundle(bad)).checks["bundle.shape"]).toBe(false);
    // Level 3 recomputes the corporate action and leaves the pause alone, whatever the token says.
    const ca = { uiMultiplier: 2n * 10n ** 18n, oraclePaused: true };
    const v3 = await proof.verifyBundle(b, stubReader(b, { archive: true, token: ca }));
    expect([v3.level, v3.ok, v3.checks["archive.token"], v3.recomputeOk]).toEqual([
      3,
      true,
      true,
      true,
    ]);
  });

  test("startedAt is not checked against updatedAt (the contract does not)", async () => {
    const b = edit((x) => {
      (x.close.round as proof.EvidenceRound).startedAt = CLOSE_TS - 50;
    });
    expect((await proof.verifyBundle(b)).level).toBe(1);
  });

  test("the round is the latest at settlement", async () => {
    const b = edit((x) => {
      x.close.after = { kind: "latest" };
      x.close.latestRoundIdAtSettle = ROUND_ID.toString();
    });
    expect((await proof.verifyBundle(b)).level).toBe(1);
  });

  test("phase boundary: the previous phase's last round, the next phase opened after the bell", async () => {
    const b = edit((x) => {
      x.close.after = {
        kind: "phaseEnd",
        nextPhaseFirst: {
          roundId: settlement.roundIdOf(2n, 1n).toString(),
          updatedAt: CLOSE_TS + 10,
        },
      };
      x.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 1n).toString();
    });
    expect((await proof.verifyBundle(b)).level).toBe(1);
    const empty = edit((x) => {
      x.close.after = { kind: "phaseEnd", nextPhaseFirst: null };
      x.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 0n).toString();
    });
    expect((await proof.verifyBundle(empty)).level).toBe(1);
  });

  test("a phase end at level 1 says what the record cannot show; level 2 reads it, so the note goes", async () => {
    const b = edit((x) => {
      x.close.after = {
        kind: "phaseEnd",
        nextPhaseFirst: {
          roundId: settlement.roundIdOf(2n, 1n).toString(),
          updatedAt: CLOSE_TS + 10,
        },
      };
      x.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 1n).toString();
    });
    const text = "does not show whether the old phase had a later round before the bell";
    const alone = await proof.verifyBundle(b);
    expect([alone.level, alone.ok]).toEqual([1, true]);
    expect(alone.notes.join(" ")).toContain(text);
    expect(alone.notes.join(" ")).toContain("level 2 reads that");
    // The old phase's next round could not be read: still unknown.
    const unread = await proof.verifyBundle(b, stubReader(b, { throwing: [NEXT_ID.toString()] }));
    expect(unread.level).toBe(1);
    expect(unread.notes.join(" ")).toContain(text);
    // Read and found at the bell: a failed check says it, not a note that nobody knows.
    const late = { roundId: NEXT_ID, answer: PRICE8, startedAt: CLOSE_TS, updatedAt: CLOSE_TS };
    const found = await proof.verifyBundle(
      b,
      stubReader(b, { rounds: { [NEXT_ID.toString()]: late } }),
    );
    expect([found.level, found.checks["chain.after"]]).toEqual([1, false]);
    expect(found.notes.join(" ")).not.toContain(text);
    const read = await proof.verifyBundle(b, stubReader(b));
    expect(read.level).toBe(2);
    expect(read.notes.join(" ")).not.toContain(text);
    // Any other evidence shows the next round, or that the close round was the feed's latest.
    expect((await proof.verifyBundle(settledBundle())).notes.join(" ")).not.toContain(text);
  });

  test("an expired day is checked at level 1 at most", async () => {
    const v = await proof.verifyBundle(expiredBundle());
    expect([v.level, v.ok]).toEqual([1, true]);
    expect(v.checks["close.expired"]).toBe(true);
    expect(v.markets.every((m) => m.voidReason === "NO_PRICE" && m.matches === true)).toBe(true);
    expect((await proof.verifyBundle(expiredBundle(), stubReader(expiredBundle()))).level).toBe(1);
  });

  test("no round evidence: level 0, outcomes from the event only", async () => {
    const v = await proof.verifyBundle(
      edit((b) => {
        b.close.round = null;
      }),
    );
    expect(v.level).toBe(0);
    expect(v.checks["markets.recompute"]).toBe(true);
    expect(v.notes.join(" ")).toContain("event");
    // A settled record without its round evidence is a failed check, never a clean level 0.
    expect([v.ok, v.checks["close.round"], v.recomputeOk]).toEqual([false, false, true]);
    const noAfter = await proof.verifyBundle(
      edit((b) => {
        b.close.after = null;
      }),
      stubReader(settledBundle()),
    );
    expect([noAfter.level, noAfter.ok, noAfter.checks["close.after"], noAfter.rpc]).toEqual([
      0,
      false,
      false,
      "none",
    ]);
  });

  test("a record with no market is refused: the factory lists no day without an open market", async () => {
    const none = edit((b) => {
      b.markets = [];
    });
    const expired = expiredBundle();
    expired.markets = [];
    for (const [b, reader] of [
      [none, undefined],
      [none, stubReader(settledBundle(), { archive: true })],
      [expired, undefined],
    ] as const) {
      const v = await proof.verifyBundle(b, reader);
      expect([v.level, v.ok, v.checks["bundle.shape"], v.recomputeOk]).toEqual([
        0,
        false,
        false,
        null,
      ]);
      expect(v.notes.join(" ")).toContain("no market");
    }
  });

  test("the final block is a block number or null", async () => {
    for (const bad of [-1, 1.5, "1234", undefined]) {
      const v = await proof.verifyBundle(
        edit((b) => {
          (b.close as { finalBlock: unknown }).finalBlock = bad;
        }),
      );
      expect([v.level, v.checks["bundle.shape"]]).toEqual([0, false]);
      expect(v.notes.join(" ")).toContain("close.finalBlock");
    }
    const none = edit((b) => {
      b.close.finalBlock = null;
    });
    expect((await proof.verifyBundle(none)).level).toBe(1);
    expect((await proof.verifyBundle(none, stubReader(none))).level).toBe(2);
  });

  test("a malformed bundle: level 0, no recompute, never throws", async () => {
    const v = await proof.verifyBundle(
      edit((b) => {
        b.date = "2026-11-24";
      }),
    );
    expect([v.level, v.ok, v.recomputeOk]).toEqual([0, false, null]);
    expect(v.checks["bundle.shape"]).toBe(false);
    const kind = await proof.verifyBundle(
      edit((b) => {
        (b.markets[0] as { kind: string }).kind = "UPDOWN";
      }),
    );
    expect(kind.checks["bundle.shape"]).toBe(false);
    const junk = await proof.verifyBundle({} as B);
    expect(junk.level).toBe(0);
  });
});

describe("levels 2 and 3 (a stub reader)", () => {
  test("level 2: the same round and the round after it from current state", async () => {
    const v = await proof.verifyBundle(settledBundle(), stubReader(settledBundle()));
    expect([v.level, v.ok, v.rpc, v.verifiedAtBlock]).toEqual([2, true, "current", 2_000]);
    for (const k of ["chain.round", "chain.after", "chain.phase"]) expect(v.checks[k]).toBe(true);
  });

  test("every level says that the markets come from the record and were not read from the chain", async () => {
    const text = "were not read from the chain";
    const b = settledBundle();
    const event = edit((x) => {
      x.close.round = null;
    });
    for (const [level, v] of [
      [0, await proof.verifyBundle(event)],
      [1, await proof.verifyBundle(b)],
      [1, await proof.verifyBundle(expiredBundle(), stubReader(expiredBundle()))],
      [2, await proof.verifyBundle(b, stubReader(b))],
      [3, await proof.verifyBundle(b, stubReader(b, { archive: true }))],
    ] as const) {
      expect(v.level).toBe(level);
      const note = v.notes.filter((n) => n.includes(text));
      expect(note).toHaveLength(1);
      expect(note[0]).toContain(
        "The market list and the markets' on-chain states come from this record",
      );
    }
  });

  test("a reader of the market contracts compares each market's strikes and result with the record", async () => {
    const b = settledBundle();
    const run = (markets: StubOptions["markets"]) =>
      proof.verifyBundle(b, stubReader(b, { archive: true, markets }));
    const good = await run({});
    expect([good.level, good.ok, good.checks["chain.markets"]]).toEqual([3, true, true]);
    expect(good.notes.join(" ")).toContain("were compared with its own contract");
    for (const wrong of [
      { edges8: [1n] },
      { winner: 77 },
      { state: "VOIDED" },
      { dayId: 1 },
      { token: FEED },
      { kind: "UPDOWN" },
      null,
    ] as const) {
      const v = await run(wrong as StubOptions["markets"]);
      expect([v.level, v.ok, v.recomputeOk, v.checks["chain.markets"]]).toEqual([
        1,
        false,
        false,
        false,
      ]);
    }
    // A node that does not answer proves nothing: the level stays, and the note says so.
    const down = await run("broken");
    expect([down.level, down.ok, down.checks["chain.markets"]]).toEqual([3, true, undefined]);
    expect(down.notes.join(" ")).toContain("were not read from the chain");
  });

  describe("a reader that cannot show the settlement is not a failed check", () => {
    /** Counts the feed and token reads of a reader. */
    const counted = (r: proof.ChainReader) => {
      const n = { reads: 0 };
      const count = <A extends unknown[], T>(f: (...a: A) => Promise<T>) => {
        return (...a: A) => {
          n.reads += 1;
          return f(...a);
        };
      };
      r.getRoundData = count(r.getRoundData);
      r.latestRoundData = count(r.latestRoundData);
      r.tokenState = count(r.tokenState);
      return n;
    };
    const chainKeys = (v: proof.BundleCheck) =>
      Object.keys(v.checks).filter((k) => /^(chain|archive)\./.test(k));
    const secret = "HTTP request failed. URL: https://rpc.example/v2/secret-key";
    const zero = (id: bigint) => ({ roundId: id, answer: 0n, startedAt: 0, updatedAt: 0 });
    /** What a node that lags answers: it has not seen the rounds around the bell. */
    const lagging = (block: bigint, archive = false) =>
      stubReader(settledBundle(), {
        archive,
        block,
        rounds: {
          [ROUND_ID.toString()]: zero(ROUND_ID),
          [NEXT_ID.toString()]: zero(NEXT_ID),
        },
      });

    test("the head read fails: no chain check, level 1 and the record's own result, with a note", async () => {
      for (const archive of [false, true])
        for (const fail of [
          () => Promise.reject(new Error(secret)),
          () => {
            throw new Error(secret);
          },
        ]) {
          const r = stubReader(settledBundle(), { archive });
          const n = counted(r);
          r.blockNumber = fail;
          const v = await proof.verifyBundle(settledBundle(), r);
          expect([v.level, v.ok, v.recomputeOk]).toEqual([1, true, true]);
          expect([v.rpc, v.verifiedAtBlock, v.chainUnread]).toEqual(["none", 0, "noAnswer"]);
          expect([chainKeys(v), n.reads]).toEqual([[], 0]);
          expect(v.notes.join(" ")).toContain("The RPC did not answer");
          expect(v.notes.join(" ")).not.toContain("secret-key");
        }
    });

    test("the head is behind the settlement block: no chain check, level 1, never a failed check", async () => {
      for (const archive of [false, true]) {
        const r = lagging(BigInt(FINAL_BLOCK) - 1n, archive);
        const n = counted(r);
        const v = await proof.verifyBundle(settledBundle(), r);
        expect([v.level, v.ok, v.recomputeOk]).toEqual([1, true, true]);
        expect([v.rpc, v.verifiedAtBlock, v.chainUnread]).toEqual(["none", 0, "behind"]);
        expect([chainKeys(v), n.reads]).toEqual([[], 0]);
        expect(v.notes.join(" ")).toContain(
          `The RPC is behind the settlement block: its latest block is ${FINAL_BLOCK - 1}, and the day settled in block ${FINAL_BLOCK}`,
        );
      }
    });

    test("at the settlement block and after it the chain checks run, and a round it does not have is a failed check", async () => {
      const at = await proof.verifyBundle(
        settledBundle(),
        stubReader(settledBundle(), { block: BigInt(FINAL_BLOCK) }),
      );
      expect([at.level, at.rpc, at.verifiedAtBlock, at.chainUnread]).toEqual([
        2,
        "current",
        FINAL_BLOCK,
        null,
      ]);
      const absent = await proof.verifyBundle(settledBundle(), lagging(BigInt(FINAL_BLOCK)));
      expect([absent.level, absent.ok, absent.checks["chain.round"]]).toEqual([1, false, false]);
    });

    describe("behind a load balancer, each read may reach another node", () => {
      const HEAD = BigInt(FINAL_BLOCK) + 40n;
      /** `behind` answers as a node that has not reached the block it is asked about: with an error. */
      const balanced = (b: proof.Bundle, behind: (nth: number) => boolean) => {
        const r = stubReader(b, { block: HEAD });
        const asked: (bigint | undefined)[] = [];
        const route = <A extends unknown[], T>(at: number, f: (...a: A) => Promise<T>) => {
          return async (...a: A) => {
            asked.push(a[at] as bigint | undefined);
            if (behind(asked.length)) throw new Error("header not found");
            return f(...a);
          };
        };
        r.getRoundData = route(2, r.getRoundData);
        r.latestRoundData = route(1, r.latestRoundData);
        return { r, asked };
      };

      test("every read is made at the one block that was read as the head", async () => {
        for (const b of [settledBundle(), phaseEndBundle()]) {
          const { r, asked } = balanced(b, () => false);
          const v = await proof.verifyBundle(b, r);
          expect([v.level, v.ok, v.verifiedAtBlock]).toEqual([2, true, Number(HEAD)]);
          expect(asked).toHaveLength(3);
          expect(new Set(asked)).toEqual(new Set([HEAD]));
        }
      });

      test("a node that is behind is asked once more, and has caught up by then", async () => {
        const { r, asked } = balanced(settledBundle(), (n) => n === 1 || n === 3);
        const v = await proof.verifyBundle(settledBundle(), r);
        expect([v.level, v.ok, asked.length]).toEqual([2, true, 5]);
        expect(v.notes.join(" ")).not.toContain("could not be read");
      });

      test("a node that stays behind leaves the check unread, never failed", async () => {
        const { r } = balanced(settledBundle(), () => true);
        const v = await proof.verifyBundle(settledBundle(), r);
        expect([v.level, v.ok, v.recomputeOk, chainKeys(v)]).toEqual([1, true, true, []]);
        expect(v.notes.join(" ")).toContain(`Round ${ROUND_ID} could not be read`);
      });

      test("the head's own answer that a round of the record is absent is still a failed check", async () => {
        // Every round a sound record names was there at the settlement, so it is in every state after it.
        for (const none of [null, zero(NEXT_ID)]) {
          const rounds = { [NEXT_ID.toString()]: none };
          const b = settledBundle();
          const v = await proof.verifyBundle(b, stubReader(b, { block: HEAD, rounds }));
          expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([1, false, false]);
        }
      });
    });

    test("a record that fails on its own is not read at all: no head read, no note about the RPC", async () => {
      const r = stubReader(settledBundle());
      let heads = 0;
      r.blockNumber = async () => {
        heads += 1;
        throw new Error("down");
      };
      const bad = edit((b) => {
        b.close.price8 = (PRICE8 + 1n).toString();
      });
      for (const b of [bad, expiredBundle()]) {
        const v = await proof.verifyBundle(b, r);
        expect([v.rpc, v.chainUnread, v.notes.join(" ").includes("The RPC")]).toEqual([
          "none",
          null,
          false,
        ]);
      }
      expect(heads).toBe(0);
    });
  });

  test("a different answer on chain stops at level 1", async () => {
    const b = settledBundle();
    const r = stubReader(b, {
      rounds: {
        [ROUND_ID.toString()]: {
          roundId: ROUND_ID,
          answer: PRICE8 + 1n,
          startedAt: CLOSE_TS - 72,
          updatedAt: CLOSE_TS - 60,
        },
      },
    });
    const v = await proof.verifyBundle(b, r);
    expect([v.level, v.ok, v.checks["chain.round"]]).toEqual([1, false, false]);
  });

  test("latest at settlement: a round written later must be after the bell", async () => {
    const b = edit((x) => {
      x.close.after = { kind: "latest" };
      x.close.latestRoundIdAtSettle = ROUND_ID.toString();
    });
    const after = (updatedAt: number) => ({
      [NEXT_ID.toString()]: { roundId: NEXT_ID, answer: PRICE8, startedAt: updatedAt, updatedAt },
    });
    expect((await proof.verifyBundle(b, stubReader(b))).level).toBe(2);
    expect(
      (await proof.verifyBundle(b, stubReader(b, { rounds: after(CLOSE_TS + 5) }))).level,
    ).toBe(2);
    const v = await proof.verifyBundle(b, stubReader(b, { rounds: after(CLOSE_TS - 1) }));
    expect(v.checks["chain.after"]).toBe(false);
  });

  test("phase boundary: the old phase has no next round (zeros or a revert)", async () => {
    const b = edit((x) => {
      x.close.after = {
        kind: "phaseEnd",
        nextPhaseFirst: {
          roundId: settlement.roundIdOf(2n, 1n).toString(),
          updatedAt: CLOSE_TS + 10,
        },
      };
      x.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 1n).toString();
    });
    expect((await proof.verifyBundle(b, stubReader(b))).level).toBe(2);
    const reverts = stubReader(b, { rounds: { [NEXT_ID.toString()]: null } });
    expect((await proof.verifyBundle(b, reverts)).level).toBe(2);
  });

  describe("the old phase's next round (SettlementOracle._closeRound)", () => {
    const b = edit((x) => {
      x.close.after = {
        kind: "phaseEnd",
        nextPhaseFirst: {
          roundId: settlement.roundIdOf(2n, 1n).toString(),
          updatedAt: CLOSE_TS + 10,
        },
      };
      x.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 1n).toString();
    });
    const oldNext = (updatedAt: number) =>
      stubReader(b, {
        rounds: {
          [NEXT_ID.toString()]: {
            roundId: NEXT_ID,
            answer: PRICE8,
            startedAt: updatedAt,
            updatedAt,
          },
        },
      });
    test("the old aggregator keeps writing after a switch: a next round after the bell is allowed", async () => {
      const v = await proof.verifyBundle(b, oldNext(CLOSE_TS + 300));
      expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([2, true, true]);
    });
    test("an old-phase next round at or before the bell fails", async () => {
      for (const at of [CLOSE_TS, CLOSE_TS - 1]) {
        const v = await proof.verifyBundle(b, oldNext(at));
        expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([1, false, false]);
      }
    });
  });

  describe("a failed read is unchecked, never absent and never a rule failure", () => {
    const latestKind = () =>
      edit((x) => {
        x.close.after = { kind: "latest" };
        x.close.latestRoundIdAtSettle = ROUND_ID.toString();
      });
    test("the next round's read throws: level 1 with a note, never level 2", async () => {
      for (const b of [settledBundle(), latestKind()]) {
        const v = await proof.verifyBundle(b, stubReader(b, { throwing: [NEXT_ID.toString()] }));
        expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([1, true, undefined]);
        expect(v.checks["chain.round"]).toBe(true);
        expect(v.notes.join(" ")).toContain(`Round ${NEXT_ID}`);
      }
    });
    test("the round's own read throws: level 1 with a note, ok from the level-1 checks", async () => {
      const b = settledBundle();
      const v = await proof.verifyBundle(b, stubReader(b, { throwing: [ROUND_ID.toString()] }));
      expect([v.level, v.ok, v.checks["chain.round"]]).toEqual([1, true, undefined]);
      expect(v.notes.join(" ")).toContain("not run");
    });
    test("a reverting read still means absent", async () => {
      const b = latestKind();
      const v = await proof.verifyBundle(
        b,
        stubReader(b, { rounds: { [NEXT_ID.toString()]: null } }),
      );
      expect([v.level, v.ok, v.checks["chain.after"]]).toEqual([2, true, true]);
    });
    test("the note carries no URL", async () => {
      const b = settledBundle();
      const r = stubReader(b);
      r.latestRoundData = async () => {
        throw new HttpRequestError({ url: "https://rpc.example/v2/secret-key", status: 429 });
      };
      const v = await proof.verifyBundle(b, r);
      expect([v.level, v.ok]).toEqual([1, true]);
      expect(v.notes.join(" ")).toContain("HTTP request failed");
      expect(v.notes.join(" ")).not.toContain("secret-key");
    });
  });

  describe("an aggregator switch after settlement (spec §16): the phase comes from the record", () => {
    const today = (p: bigint) => ({
      roundId: settlement.roundIdOf(p, 3n),
      answer: PRICE8,
      startedAt: CLOSE_TS + 9_000,
      updatedAt: CLOSE_TS + 9_000,
    });
    test("settled from phase 1 with its next round; the proxy is on phase 2 today", async () => {
      const b = settledBundle();
      const v = await proof.verifyBundle(b, stubReader(b, { latest: today(2n) }));
      expect([v.level, v.ok]).toEqual([2, true]);
    });
    test("settled as the latest round of phase 1; the old aggregator now reverts for the next id", async () => {
      const b = edit((x) => {
        x.close.after = { kind: "latest" };
        x.close.latestRoundIdAtSettle = ROUND_ID.toString();
      });
      const r = stubReader(b, { latest: today(2n), rounds: { [NEXT_ID.toString()]: null } });
      const v = await proof.verifyBundle(b, r);
      expect([v.level, v.ok]).toEqual([2, true]);
    });
    test("settled after a switch to phase 2 (phase-1 round); the proxy moved on to phase 3", async () => {
      const b = edit((x) => {
        x.close.after = {
          kind: "phaseEnd",
          nextPhaseFirst: {
            roundId: settlement.roundIdOf(2n, 1n).toString(),
            updatedAt: CLOSE_TS + 10,
          },
        };
        x.close.latestRoundIdAtSettle = settlement.roundIdOf(2n, 1n).toString();
      });
      const v = await proof.verifyBundle(b, stubReader(b, { latest: today(3n) }));
      expect([v.level, v.ok]).toEqual([2, true]);
      for (const k of ["close.phase", "chain.after", "chain.phase"]) expect(v.checks[k]).toBe(true);
    });
  });

  test("the corporate-action and pause flags are the record's word until level 3 reads the token", async () => {
    const note =
      "The corporate-action and pause flags come from this record; only level 3 reads them from the chain.";
    const paused = pausedBundle();
    // A day settled at a price, relabelled as paused: levels 1 and 2 cannot tell, so the notes say so.
    const relabelled = await proof.verifyBundle(paused, stubReader(paused));
    expect([relabelled.level, relabelled.ok, relabelled.recomputeOk]).toEqual([2, true, true]);
    expect(relabelled.notes).toContain(note);
    // Level 3 reads the token: the flag is refuted there.
    const read = await proof.verifyBundle(paused, stubReader(paused, { archive: true }));
    expect([read.level, read.ok, read.checks["archive.token"]]).toEqual([2, false, false]);
    expect(read.notes).not.toContain(note);

    const b = settledBundle();
    const event = edit((x) => {
      x.close.round = null;
    });
    const corp = corpActionBundle();
    const sameBlock = { archive: true, token: { oraclePaused: true }, tokenBefore: {} };
    for (const v of [
      await proof.verifyBundle(event),
      await proof.verifyBundle(b),
      await proof.verifyBundle(b, stubReader(b)),
      await proof.verifyBundle(corp),
      await proof.verifyBundle(b, stubReader(b, sameBlock)),
    ])
      expect(v.notes.filter((n) => n === note)).toHaveLength(1);
    const level3 = await proof.verifyBundle(b, stubReader(b, { archive: true }));
    expect(level3.level).toBe(3);
    // An expired day has no flags: the oracle never looked at the token.
    for (const v of [level3, await proof.verifyBundle(expiredBundle())])
      expect(v.notes).not.toContain(note);
  });

  test("level 3 with an archive reader; token state that disagrees stops at level 2", async () => {
    const b = settledBundle();
    const v = await proof.verifyBundle(b, stubReader(b, { archive: true }));
    expect([v.level, v.rpc]).toEqual([3, "archive"]);
    const ca = await proof.verifyBundle(
      b,
      stubReader(b, { archive: true, token: { uiMultiplier: 2n * 10n ** 18n } }),
    );
    expect([ca.level, ca.checks["archive.token"]]).toEqual([2, false]);
    // Level 3 recomputes the corporate-action void: a definite disagreement is a recompute mismatch.
    expect(ca.recomputeOk).toBe(false);
    const moved = stubReader(b, {
      archive: true,
      latest: {
        roundId: settlement.roundIdOf(1n, 12n),
        answer: PRICE8,
        startedAt: 0,
        updatedAt: 0,
      },
    });
    expect((await proof.verifyBundle(b, moved)).checks["archive.latest"]).toBe(false);
  });

  test("level 3 reads end-of-block state: a change later in the settlement block is a note, not a failure", async () => {
    const b = settledBundle();
    const later = settlement.roundIdOf(1n, 12n);
    const round = stubReader(b, {
      archive: true,
      latest: {
        roundId: later,
        answer: PRICE8,
        startedAt: CLOSE_TS + 90,
        updatedAt: CLOSE_TS + 90,
      },
      latestBefore: {
        roundId: NEXT_ID,
        answer: PRICE8,
        startedAt: CLOSE_TS + 40,
        updatedAt: CLOSE_TS + 40,
      },
    });
    const v = await proof.verifyBundle(b, round);
    expect([v.level, v.ok, v.checks["archive.latest"], v.checks["archive.token"]]).toEqual([
      2,
      true,
      undefined,
      true,
    ]);
    expect(v.notes.join(" ")).toContain(
      "changed within the settlement block; whether before or after the settlement transaction cannot be told, so it was not checked",
    );
    expect(v.recomputeOk).toBe(true);
    // Fixed by chain history: rebuilding cannot reach level 3 (the indexer does not queue it again).
    expect(proof.sameBlockShortfall(v)).toBe(true);
    // The same note with a failed token read: the next attempt may read it, so it is not fixed.
    round.tokenState = async () => {
      throw new Error("HTTP request failed: 429");
    };
    const failed = await proof.verifyBundle(b, round);
    expect([failed.level, failed.ok, failed.checks["archive.token"]]).toEqual([2, true, undefined]);
    expect(proof.sameBlockShortfall(failed)).toBe(false);
    const paused = stubReader(b, { archive: true, token: { oraclePaused: true }, tokenBefore: {} });
    const p = await proof.verifyBundle(b, paused);
    expect([p.level, p.ok, p.checks["archive.token"]]).toEqual([2, true, undefined]);
    expect(proof.sameBlockShortfall(p)).toBe(true);
    const always = stubReader(b, { archive: true, token: { oraclePaused: true } });
    const a = await proof.verifyBundle(b, always);
    expect([a.checks["archive.token"], a.recomputeOk]).toEqual([false, false]);
  });

  test("level 3: a different phase at the end of the settlement block fails; it is never a same-block note", async () => {
    const b = settledBundle();
    const r = stubReader(b, {
      archive: true,
      latest: {
        roundId: settlement.roundIdOf(2n, 1n),
        answer: PRICE8,
        startedAt: CLOSE_TS + 90,
        updatedAt: CLOSE_TS + 90,
      },
      latestBefore: { roundId: NEXT_ID, answer: PRICE8, startedAt: 0, updatedAt: CLOSE_TS + 40 },
    });
    const v = await proof.verifyBundle(b, r);
    expect([v.level, v.ok, v.checks["archive.latest"]]).toEqual([2, false, false]);
    expect(v.notes.join(" ")).not.toContain("settlement block");
    // Not a recompute mismatch: the round evidence is a level-3 check, the outcomes still recompute.
    expect(v.recomputeOk).toBe(true);
  });

  test("a broken archive RPC is never a recompute mismatch", async () => {
    const b = settledBundle();
    const v = await proof.verifyBundle(b, stubReader(b, { archive: true, broken: true }));
    expect([v.level, v.ok, v.recomputeOk]).toEqual([1, true, true]);
    expect(proof.sameBlockShortfall(v)).toBe(false);
  });

  test("a reader that throws outside a read leaves no URL in the notes", async () => {
    const r = stubReader(settledBundle());
    Object.defineProperty(r, "archive", {
      get() {
        throw new Error("HTTP request failed. URL: https://rpc.example/v2/secret-key");
      },
    });
    const v = await proof.verifyBundle(settledBundle(), r);
    expect(v.level).toBe(0);
    expect(v.notes.join(" ")).not.toContain("secret-key");
    expect(v.notes.join(" ")).toContain("<url>");
  });

  test("a broken RPC never throws: level 1 with notes, nothing counted as failed", async () => {
    const v = await proof.verifyBundle(
      settledBundle(),
      stubReader(settledBundle(), { broken: true }),
    );
    expect([v.level, v.ok]).toEqual([1, true]);
    for (const k of ["chain.round", "chain.after", "chain.phase"])
      expect(v.checks[k]).toBeUndefined();
    expect(v.notes.length).toBeGreaterThan(0);
  });
});

// Error("No data present"), ABI-encoded: what an older Chainlink aggregator reverts with for a round it never wrote.
const NO_DATA =
  "0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000f4e6f20646174612070726573656e740000000000000000000000000000000000";

describe("helpers", () => {
  test("jumpRatio: answer / reference to 4 decimals, toward zero", () => {
    expect(proof.jumpRatio(PRICE8, REF8)).toBe("1.0179");
    expect(proof.jumpRatio(REF8, REF8)).toBe("1.0000");
    expect(proof.jumpRatio(0n, REF8)).toBe("0.0000");
  });

  test("viemChainReader parses rounds, turns a revert into null and rethrows anything else", async () => {
    const calls: Record<string, unknown>[] = [];
    const heads: (number | undefined)[] = [];
    const client = {
      readContract: async (p: Record<string, unknown>) => {
        calls.push(p);
        const id = (p.args as bigint[] | undefined)?.[0];
        if (id === 99n)
          throw new ContractFunctionRevertedError({
            abi: [],
            functionName: "getRoundData",
            data: NO_DATA,
          });
        if (id === 98n) throw new ContractFunctionZeroDataError({ functionName: "getRoundData" });
        if (id === 97n) throw new HttpRequestError({ url: "https://rpc.example/key", status: 429 });
        if (id === 96n) throw new Error("socket hang up");
        if (id === 95n)
          throw new ExecutionRevertedError({ message: "gas required exceeds allowance (0)" });
        if (id === 94n)
          throw new ContractFunctionRevertedError({
            abi: [],
            functionName: "getRoundData",
            message: "out of gas",
          });
        if (id === 93n) throw new ExecutionRevertedError({ message: "execution reverted" });
        if (p.functionName === "uiMultiplier" || p.functionName === "newUIMultiplier")
          return 10n ** 18n;
        if (p.functionName === "effectiveAt") return 0n;
        if (p.functionName === "oraclePaused") return false;
        return [ROUND_ID, PRICE8, 10n, 20n, ROUND_ID];
      },
      getBlockNumber: async (o?: { cacheTime?: number }) => {
        heads.push(o?.cacheTime);
        return 77n;
      },
    } as unknown as PublicClient;
    const r = proof.viemChainReader(client, true);
    expect(await r.getRoundData(FEED, ROUND_ID, 5n)).toEqual({
      roundId: ROUND_ID,
      answer: PRICE8,
      startedAt: 10,
      updatedAt: 20,
    });
    expect(calls[0]?.blockNumber).toBe(5n);
    expect(await r.getRoundData(FEED, 99n)).toBeNull();
    expect(await r.getRoundData(FEED, 98n)).toBeNull();
    await expect(r.getRoundData(FEED, 97n)).rejects.toThrow(HttpRequestError);
    await expect(r.getRoundData(FEED, 96n)).rejects.toThrow("socket hang up");
    // Out of gas or a gas cap is not the contract's answer: rethrown, never "absent".
    await expect(r.getRoundData(FEED, 95n)).rejects.toThrow(ExecutionRevertedError);
    await expect(r.getRoundData(FEED, 94n)).rejects.toThrow(ContractFunctionRevertedError);
    expect(await r.getRoundData(FEED, 93n)).toBeNull();
    expect(proof.isRevert(new ExecutionRevertedError({ message: "execution reverted" }))).toBe(
      true,
    );
    expect(
      proof.isRevert(new ExecutionRevertedError({ message: "gas required exceeds allowance (0)" })),
    ).toBe(false);
    expect((await r.tokenState(FEED, 5n)).oraclePaused).toBe(false);
    // The head decides whether the chain checks run, so it is read, never taken from viem's cache.
    expect(await r.blockNumber()).toBe(77n);
    expect(heads).toEqual([0]);
    expect(r.archive).toBe(true);
  });

  // A JSON-RPC error answer turned into the error readContract throws, along viem's own path: the transport's class
  // by code (buildRequest), then getCallError (node errors), then getContractError.
  const rpcError = (code: number, message: string, data?: string) => {
    const req = new RpcRequestError({
      body: {},
      error: data === undefined ? { code, message } : { code, message, data },
      url: "https://rpc.example/key",
    });
    const transport =
      code === InternalRpcError.code
        ? new InternalRpcError(req)
        : code === InvalidInputRpcError.code
          ? new InvalidInputRpcError(req)
          : req;
    return getContractError(getCallError(transport, {}), {
      abi: [],
      functionName: "getRoundData",
      args: [1n],
    });
  };

  test("isRevert: the contract's own revert, with or without revert data, is absent", () => {
    expect(proof.isRevert(rpcError(3, "execution reverted: No data present", NO_DATA))).toBe(true);
    expect(proof.isRevert(rpcError(3, "execution reverted", "0x"))).toBe(true);
    expect(proof.isRevert(rpcError(-32603, "execution reverted"))).toBe(true);
    expect(proof.isRevert(rpcError(-32000, "execution reverted"))).toBe(true);
  });

  test("isRevert: only a positive revert counts (data, a revert reason, an empty return, ExecutionRevertedError)", () => {
    const cf = { abi: [], functionName: "getRoundData" } as const;
    // A Chainlink-style revert: Error("No data present") as revert data.
    const chainlink = new ContractFunctionRevertedError({ ...cf, data: NO_DATA });
    expect(chainlink.reason).toBe("No data present");
    expect(proof.isRevert(chainlink)).toBe(true);
    // "execution reverted" with empty data (anvil's revert() and the MCP's absent-round shim).
    expect(
      proof.isRevert(
        new ContractFunctionRevertedError({ ...cf, data: "0x", message: "execution reverted" }),
      ),
    ).toBe(true);
    expect(
      proof.isRevert(new ContractFunctionRevertedError({ ...cf, message: "execution reverted" })),
    ).toBe(true);
    // An empty return.
    expect(
      proof.isRevert(new ContractFunctionZeroDataError({ functionName: "getRoundData" })),
    ).toBe(true);
    // A revert with data the ABI does not know (a custom error).
    expect(proof.isRevert(new ContractFunctionRevertedError({ ...cf, data: "0xdeadbeef" }))).toBe(
      true,
    );
    expect(proof.isRevert(rpcError(3, "execution reverted", "0xdeadbeef"))).toBe(true);
    // No data and a reason that does not say it reverted: not the contract's answer, whatever the node wrote.
    expect(
      proof.isRevert(new ContractFunctionRevertedError({ ...cf, message: "No data present" })),
    ).toBe(false);
    expect(proof.isRevert(new ContractFunctionRevertedError({ ...cf }))).toBe(false);
    expect(proof.isRevert(rpcError(-32603, "something unexpected happened"))).toBe(false);
  });

  test.each([
    "header not found",
    "missing trie node 6a1b2c (path ) state 0x6a1b2c is not available",
    "unknown block",
    "block not found",
    "state not available",
    "state is not available",
    "state unavailable",
    "required historical state unavailable (reexec=128)",
    "historical state not available in path scheme yet",
    "state has been pruned",
    "request timed out",
    "rate limit exceeded",
    "header for hash not found",
    "block #123 not found",
    "no state available for block 0x7b",
    "context deadline exceeded",
    "distance to target block exceeds maximum proof window",
  ])(
    "isRevert: a node failure (-32603 %p) is not a revert, so it is never an absent round",
    (msg) => {
      const e = rpcError(-32603, msg);
      // viem files it as a contract revert carrying the node's message as its reason...
      expect(e.walk((x) => x instanceof ContractFunctionRevertedError)).not.toBeNull();
      // ...which the reader must not read as the contract's answer.
      expect(proof.isRevert(e)).toBe(false);
      expect(proof.isRevert(rpcError(-32000, msg))).toBe(false);
    },
  );

  test("isRevert: gas failures stay non-reverts through the RPC path too", () => {
    expect(proof.isRevert(rpcError(-32603, "out of gas"))).toBe(false);
    expect(proof.isRevert(rpcError(-32000, "gas required exceeds allowance (0)"))).toBe(false);
    expect(proof.isRevert(rpcError(-32603, "gas cap exceeded"))).toBe(false);
  });

  // Words that keep a search for "block … not found" looking to the end of the text again and again.
  const page = (length: number) => "header block ".repeat(Math.ceil(length / 13)).slice(0, length);

  test("isRevert: a megabyte of text from the node does not hold the caller up", () => {
    const text = page(1_000_000);
    const errors = [
      rpcError(-32603, text),
      rpcError(-32603, `execution reverted ${text}`),
      rpcError(3, `execution reverted ${text}`, NO_DATA),
      new BaseError(text, { details: text }),
    ];
    const t = performance.now();
    expect(errors.map((e) => proof.isRevert(e))).toEqual([false, true, true, false]);
    // A few milliseconds; the bound leaves room for a busy computer.
    expect(performance.now() - t).toBeLessThan(3_000);
  });

  test("isRevert: a long text hides neither the revert nor the node failure behind it", () => {
    const cf = { abi: [], functionName: "getRoundData" } as const;
    const long = page(10_000);
    const outer = (cause: Error) => new BaseError(long, { cause });
    expect(proof.isRevert(outer(rpcError(3, "execution reverted", NO_DATA)))).toBe(true);
    expect(proof.isRevert(outer(rpcError(-32000, "execution reverted")))).toBe(true);
    expect(proof.isRevert(outer(rpcError(-32603, "header not found")))).toBe(false);
    // The same error: its short message is long, and only its details name the node's failure.
    const cause = new BaseError("RPC request failed.", { details: "missing trie node" });
    const both = new ContractFunctionRevertedError({
      ...cf,
      message: `execution reverted ${long}`,
      cause,
    });
    expect(both.details).toBe("missing trie node");
    expect(proof.isRevert(both)).toBe(false);
    // The node's failure stands at the end of the part of the reason that is read; the short message repeats the
    // reason after words of its own, so there it is cut off.
    const late = `execution reverted ${page(1_930)} not found`;
    expect(proof.isRevert(new ContractFunctionRevertedError({ ...cf, message: late }))).toBe(false);
  });

  test("isRevert: a node message that is not text is no revert, and no fault of the reader", () => {
    const cause = new BaseError("RPC request failed.", { details: 42 as unknown as string });
    expect(proof.isRevert(new BaseError("call failed", { cause }))).toBe(false);
  });

  test("isRevert: what stands only far into a long text is never the contract's answer", () => {
    const long = page(10_000);
    // viem reads the whole text and files both as an ExecutionRevertedError.
    for (const late of ["gas required exceeds allowance (0)", "execution reverted"]) {
      const e = rpcError(-32000, `${long} ${late}`);
      expect(e.walk((x) => x instanceof ExecutionRevertedError)).not.toBeNull();
      expect(proof.isRevert(e)).toBe(false);
    }
    expect(proof.isRevert(rpcError(-32603, `${long} execution reverted`))).toBe(false);
  });

  test("viemChainReader rethrows a node failure instead of answering an absent round", async () => {
    const client = {
      readContract: async () => {
        throw rpcError(-32603, "header not found");
      },
    } as unknown as PublicClient;
    const r = proof.viemChainReader(client, false);
    await expect(r.getRoundData(FEED, ROUND_ID, 5n)).rejects.toThrow(/header not found/);
    await expect(r.latestRoundData(FEED, 5n)).rejects.toThrow(/header not found/);
  });
});
