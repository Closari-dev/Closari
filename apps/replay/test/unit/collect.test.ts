// The collector on a made-up chain. No network.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settlement } from "@closari/core";
import { type Asset, type Chain, collect, lastBlockAt, openCache } from "../../src/collect.ts";
import { renderDataset, verifyDataset, writeDataset } from "../../src/dataset.ts";
import type { Dataset } from "../../src/types.ts";
import { windowEnding } from "../../src/window.ts";

setDefaultTimeout(60_000);

const { roundIdOf, phaseOf } = settlement;
type Round = settlement.Round;

// Bells at 21:00 UTC. The window is Tuesday 2026-11-17 and Wednesday 11-18; its earliest session opens on Thursday 11-12.
const MON = 1_794_862_800;
const TUE = MON + 86_400;
const WED = TUE + 86_400;
const FROM = 1_794_493_800;
const window = windowEnding("2026-11-18", 2);

/** About 3.7 blocks a second, at a pace that drifts. */
const GENESIS = 1_794_000_000;
const tsOf = (n: number) => GENESIS + Math.floor(n * 0.27 + 900 * Math.sin(n / 50_000));
const HEAD = Math.ceil((WED + 12_000 - GENESIS) / 0.27);

/** Rounds of one phase every `step` seconds, numbered from 1. */
const series = (phase: bigint, start: number, end: number, step: number): Round[] =>
  Array.from({ length: Math.floor((end - start) / step) + 1 }, (_, i) => ({
    roundId: roundIdOf(phase, BigInt(i + 1)),
    answer: 10_000_000_000n + phase * 1_000_000n + BigInt(i),
    startedAt: start + i * step - 12,
    updatedAt: start + i * step,
  }));

const asset = (ticker: string, n: number): Asset => ({
  ticker,
  token: `0x${String(n).repeat(40)}`,
  feed: `0x${String(n + 4).repeat(40)}`,
  tickPrice8: "50000000",
  tieBandBps: 50,
});
const ONE = asset("ONE", 1);
const TWO = asset("TWO", 2);
const FEEDS: Record<string, Round[]> = {
  [ONE.feed]: series(1n, GENESIS + 77, WED + 11_000, 1_801),
  // A new aggregator takes over 500 s before the Tuesday bell, and the old one goes on.
  [TWO.feed]: [
    ...series(1n, GENESIS + 99, WED + 9_000, 5_003),
    ...series(2n, TUE - 500, WED + 9_000, 7_001),
  ],
};
const latestAt = (feed: string, ts: number) =>
  (FEEDS[feed] ?? []).filter((r) => r.updatedAt <= ts).at(-1)?.roundId ?? 0n;

type Fake = Chain & { calls: string[] };
/** `failAt`: the call with that number fails, as a lost connection would. */
function fakeChain(change: Partial<Chain> = {}, failAt = Number.POSITIVE_INFINITY): Fake {
  const calls: string[] = [];
  const count = (what: string) => {
    calls.push(what);
    if (calls.length === failAt) throw new Error("connection lost");
  };
  return {
    calls,
    header: async (block) => {
      count("header");
      const n = block === "latest" ? HEAD : block;
      return { ts: tsOf(n), block: n };
    },
    latestRounds: async (feeds) => {
      count("latest");
      return feeds.map((f) => latestAt(f, tsOf(HEAD)));
    },
    rounds: async (feed, ids) => {
      count("rounds");
      return ids.map((id) => FEEDS[feed]?.find((r) => r.roundId === id) ?? null);
    },
    states: async (block, assets) => {
      count("states");
      const token = {
        uiMultiplier: 10n ** 18n,
        newUIMultiplier: 10n ** 18n,
        effectiveAt: 0n,
        oraclePaused: false,
      };
      return assets.map((a) => ({ token, latest: latestAt(a.feed, tsOf(block)) }));
    },
    ...change,
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "closari-collect-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (chain: Chain, assets = [ONE, TWO], cache = join(dir, "collected.jsonl")) =>
  collect({ chain, window, assets, cache: openCache(cache), log: () => {} });
function verdict(d: Dataset) {
  const place = join(dir, "dataset");
  rmSync(place, { recursive: true, force: true });
  writeDataset(place, d);
  return verifyDataset(place);
}

describe("lastBlockAt", () => {
  test("finds the last block of the second, or of the last second before it that has one", async () => {
    let reads = 0;
    const header = async (n: number | "latest") => {
      reads += 1;
      return { ts: tsOf(n as number), block: n as number };
    };
    const [lo, hi] = [await header(1), await header(HEAD)];
    reads = 0;
    const targets = Array.from({ length: 200 }, (_, i) => GENESIS + 5_000 + i * 5_077);
    for (const ts of targets) {
      const b = await lastBlockAt(header, ts, lo, hi);
      expect(b.ts).toBe(tsOf(b.block));
      expect(b.ts).toBeLessThanOrEqual(ts);
      expect(tsOf(b.block + 1)).toBeGreaterThan(ts);
    }
    expect(reads / targets.length).toBeLessThan(15); // halving would need 22 reads
  });

  test("needs a block on each side of the time", async () => {
    const at = (ts: number, block: number) => ({ ts, block });
    const header = async () => at(0, 0);
    await expect(lastBlockAt(header, 5, at(6, 1), at(9, 2))).rejects.toThrow("no block search");
    await expect(lastBlockAt(header, 9, at(6, 1), at(9, 2))).rejects.toThrow("no block search");
  });
});

describe("collect", () => {
  test("gives a dataset that verifies: blocks, rounds, bounds and token states", async () => {
    const chain = fakeChain();
    const d = await run(chain);
    expect(verdict(d)).toEqual({ errors: [], tokenDays: 4 });

    for (const [i, [listing, settle]] of [
      [MON + 420, TUE + 301],
      [TUE + 420, WED + 301],
    ].entries()) {
      const b = d.blocks[i];
      expect(b?.listing.ts).toBe(listing as number);
      expect(b?.settlement.ts).toBe(settle as number);
      expect(tsOf((b?.listing.block ?? 0) + 1)).toBeGreaterThan(listing as number);
    }

    const inWindow = (r: Round) => r.updatedAt >= FROM && r.updatedAt <= WED + 301;
    const opening = (r: Round) => settlement.aggRoundOf(r.roundId) === 1n;
    for (const { ticker, feed } of [ONE, TWO])
      expect(d.rounds[ticker]).toEqual(
        (FEEDS[feed] ?? []).filter((r) => opening(r) || inWindow(r)),
      );
    expect(d.rounds.ONE?.length).toBeGreaterThan(250); // more than two pages

    const [old, now] = d.manifest.walked?.TWO ?? [];
    expect(now).toEqual({ phase: 2, rounds: [1, 13], before: null, after: TUE - 500 + 13 * 7_001 });
    expect(old?.before).toBeLessThan(FROM);
    expect(old?.after).toBeGreaterThan(WED + 301);
    expect(d.manifest.rpcKind).toBe("archive");
    // Wednesday's listing block shows the new aggregator's latest round.
    expect(phaseOf(BigInt(d.tokens.TWO?.[1]?.latestRounds?.listing ?? 0))).toBe(2n);
    // One call per block for both tickers.
    expect(chain.calls.filter((c) => c === "states")).toHaveLength(4);
  });

  test("a second without a block settles in the next one that has some", async () => {
    // No block from 290 s to 350 s after the Tuesday bell.
    const [from, to] = [TUE + 290, TUE + 350];
    const jump = (ts: number) => (ts < from ? ts : Math.max(ts, to));
    const chain = fakeChain();
    const { header } = chain;
    chain.header = async (n) => {
      const b = await header(n);
      return { ...b, ts: jump(b.ts) };
    };
    const d = await run(chain, [ONE]);
    expect(d.blocks[0]?.settlement.ts).toBe(to);
    expect(tsOf((d.blocks[0]?.settlement.block ?? 0) + 1)).toBeGreaterThan(to);
    expect(d.blocks[0]?.listing.ts).toBe(MON + 420);
    expect(chain.calls.filter((c) => c === "header").length).toBeLessThan(80);
    expect(verdict(d).errors).toEqual([]);
  });

  test("an interrupted run goes on where it stopped, and ends with the same bytes", async () => {
    const whole = fakeChain();
    const expected = renderDataset(await run(whole, [ONE, TWO], join(dir, "whole.jsonl")));
    for (const failAt of [1, 5, 30, whole.calls.length - 2]) {
      const file = join(dir, `cut-${failAt}.jsonl`);
      const before = fakeChain({}, failAt);
      await expect(run(before, [ONE, TWO], file)).rejects.toThrow("connection lost");
      const after = fakeChain();
      expect(renderDataset(await run(after, [ONE, TWO], file))).toEqual(expected);
      // At most one search is done twice, and the head, the latest rounds and the failed call.
      expect(before.calls.length + after.calls.length).toBeLessThan(whole.calls.length + 20);
    }
    const again = fakeChain();
    await run(again, [ONE, TWO], join(dir, "whole.jsonl"));
    expect(again.calls).toEqual(["header", "latest"]);
  });

  test("a second run with more tickers reads only what is new", async () => {
    await run(fakeChain(), [ONE]);
    const chain = fakeChain();
    const d = await run(chain, [ONE, TWO]);
    expect(verdict(d)).toEqual({ errors: [], tokenDays: 4 });
    expect(chain.calls.filter((c) => c === "header")).toHaveLength(1);
    expect(chain.calls.filter((c) => c === "states")).toHaveLength(4);
  });

  test("a line of the cache that was cut off is read again", async () => {
    const file = join(dir, "collected.jsonl");
    const d = await run(fakeChain());
    writeFileSync(file, readFileSync(file, "utf8").slice(0, -40));
    const chain = fakeChain();
    expect(await run(chain)).toEqual(d);
    expect(chain.calls).toEqual(["header", "latest", "states"]);
    expect(
      readFileSync(file, "utf8")
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l)),
    ).toBeArray();
  });

  test("without an archive RPC the token states are unknown", async () => {
    const d = await run(fakeChain({ states: null }));
    expect(verdict(d)).toEqual({ errors: [], tokenDays: 4 });
    expect(d.manifest.rpcKind).toBe("current");
    expect(d.tokens.ONE?.[0]).toEqual({
      iso: "2026-11-17",
      listing: "unknown",
      settlement: "unknown",
    });
  });

  test("a round that does not answer stops the run: it is never left out", async () => {
    const { rounds } = fakeChain();
    const gone = roundIdOf(1n, 400n);
    const chain = fakeChain({
      rounds: async (feed, ids) =>
        // Only when a whole page is read: the searches must not trip over it.
        (await rounds(feed, ids)).map((r, i) =>
          ids.length > 1 && ids[1] === (ids[0] ?? 0n) + 1n && ids[i] === gone ? null : r,
        ),
    });
    await expect(run(chain, [ONE])).rejects.toThrow("round 400 of phase 1");
  });

  test("a node that lags behind is caught by the proxy's own answers in the blocks", async () => {
    const { latestRounds, rounds } = fakeChain();
    const behind = async (feeds: Asset["feed"][]) =>
      (await latestRounds(feeds)).map((id) => id - 30n);
    const chain = fakeChain({
      latestRounds: behind,
      rounds: async (feed, ids) => {
        const [last = 0n] = await behind([feed]);
        return (await rounds(feed, ids)).map((r, i) => ((ids[i] ?? 0n) > last ? null : r));
      },
    });
    const { errors, tokenDays } = verdict(await run(chain, [ONE]));
    expect(tokenDays).toBe(0);
    expect(errors[0]).toStartWith(
      "chainlink/ONE.jsonl: in the settlement block of 2026-11-18 the proxy's latest round is",
    );
  });

  test("a window whose last day can still change is refused", async () => {
    const early = Math.floor((WED + 5_000 - GENESIS) / 0.27);
    const header = async (n: number | "latest") => {
      const block = n === "latest" ? early : n;
      return { ts: tsOf(block), block };
    };
    await expect(run(fakeChain({ header }))).rejects.toThrow("settle window of 2026-11-18");
  });
});

describe("verifyDataset on collected data", () => {
  const errorsAfter = async (change: (d: Dataset) => void) => {
    const d = structuredClone(await run(fakeChain(), [ONE]));
    change(d);
    return verdict(d).errors;
  };
  const walk = (d: Dataset) => {
    const w = d.manifest.walked?.ONE?.[0];
    if (!w?.rounds) throw new Error("nothing was walked");
    return w as typeof w & { rounds: [number, number] };
  };

  test("rounds left out at the start or at the end of a feed", async () => {
    const start = await errorsAfter((d) => d.rounds.ONE?.splice(1, 1));
    expect(start).toEqual([
      "chainlink/ONE.jsonl: not the rounds that the manifest says were walked",
    ]);
    const end = await errorsAfter((d) => d.rounds.ONE?.pop());
    expect(end[0]).toBe("chainlink/ONE.jsonl: not the rounds that the manifest says were walked");
  });

  test("a walk that itself stopped short", async () => {
    const late = await errorsAfter((d) => {
      d.rounds.ONE?.splice(1, 1);
      walk(d).rounds[0] += 1;
      walk(d).before = FROM + 100;
    });
    expect(late).toEqual(["chainlink/ONE.jsonl: phase 1 starts too late, a round is missing"]);
    const short = await errorsAfter((d) => {
      walk(d).after = d.rounds.ONE?.pop()?.updatedAt ?? 0;
      walk(d).rounds[1] -= 1;
    });
    expect(short[0]).toBe("chainlink/ONE.jsonl: phase 1 ends too early, a round is missing");
  });

  test("no walk, no addresses, or token states that do not fit the RPC kind", async () => {
    expect(await errorsAfter((d) => delete d.manifest.walked)).toEqual([
      "chainlink/ONE.jsonl: not the rounds that the manifest says were walked",
    ]);
    expect(await errorsAfter((d) => delete d.manifest.tickers[0]?.feed)).toEqual([
      "manifest.json: ONE needs the address of its feed",
    ]);
    const unknown = await errorsAfter((d) => {
      const [day] = d.tokens.ONE ?? [];
      if (day) day.settlement = "unknown";
    });
    expect(unknown).toEqual(["tokens/ONE.jsonl: 2026-11-17 does not fit rpcKind archive"]);
  });
});
