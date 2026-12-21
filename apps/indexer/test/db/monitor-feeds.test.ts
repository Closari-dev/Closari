import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { Address } from "viem";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { inTradingWindow } from "../../src/monitor/checks.ts";
import type { FeedRead } from "../../src/monitor/data.ts";
import { monitorJobs, startMonitor } from "../../src/monitor/monitor.ts";
import {
  A,
  blockHash,
  SCENARIO as S,
  scenarioLogs,
  scenarioReader,
  testCtx,
  waitFor,
} from "../support/index.ts";

const ZERO = A(0);
const feed = {
  latest: { roundId: (1n << 64n) | 9n, answer: 19_000_000_000n, updatedAt: 0 } as FeedRead,
  controller: ZERO as Address,
  answers: [] as bigint[],
};
const chain = {
  pool: async () => {
    throw new Error("not used");
  },
  markets: async () => [],
  feeds: {
    latest: async () => feed.latest,
    accessController: async () => feed.controller,
    answersSince: async () => feed.answers,
  },
};

describe.skipIf(noPg())("feed alerts (spec §11.6)", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  let now = S.open + 3_600; // inside Wednesday's session
  const jobs = monitorJobs(chain as never);
  const feeds = jobs[2] as (typeof jobs)[number];
  const open = async () =>
    (
      await t.sql`select key, severity from alerts where source = 'monitor' and resolved_at is null
        and key like 'feed%'`
    )
      .map((r) => `${r.key}:${r.severity}`)
      .sort();

  beforeAll(async () => {
    t = await freshDatabase();
    ix = await testCtx(t, scenarioReader());
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    ix.reader.block = async () => ({ hash: blockHash(S.lastBlock), timestamp: now });
    // The database is in step with the head: step sizes are measured.
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("three jobs: cheap, sweep and feeds", () => {
    expect(jobs.map((j) => j.name)).toEqual(["monitor.cheap", "monitor.sweep", "monitor.feeds"]);
  });

  test("a feed older than 20 h inside the session is warn; fresh, or outside the session, it clears", async () => {
    feed.latest = { ...feed.latest, updatedAt: now - 72_001 };
    await feeds.run(ix);
    expect(await open()).toEqual([`feedStale:${S.clFeed}:warn`]);
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([]);
    now = S.close + 7_200;
    feed.latest = { ...feed.latest, updatedAt: now - 100_000 };
    await feeds.run(ix);
    expect(await open()).toEqual([]);
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
  });

  test("an access controller on the proxy is critical and clears", async () => {
    feed.controller = A(0xac);
    await feeds.run(ix);
    expect(await open()).toEqual([`feedAccessController:${S.clFeed}:critical`]);
    feed.controller = ZERO;
    await feeds.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a phase change is warn for a day, then clears", async () => {
    feed.latest = { ...feed.latest, roundId: (2n << 64n) | 1n };
    await feeds.run(ix);
    expect(await open()).toEqual([`feedPhaseChange:${S.clFeed}:warn`]);
    now += 86_400;
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a median step more than 25% above the band is warn; it is measured hourly", async () => {
    feed.answers = [10_000_000_000n, 10_070_000_000n, 10_000_000_000n, 10_070_000_000n];
    now += 3_600;
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([`feedStepAboveBand:${S.clFeed}:warn`]);
    feed.answers = [10_000_000_000n, 10_052_000_000n, 10_000_000_000n];
    now += 60; // within the hour: the step is not measured again
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([`feedStepAboveBand:${S.clFeed}:warn`]);
    now += 3_600;
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([]);
  });

  test("a phase switch inside a settle window (after the bell, outside the session) is raised at once and held", async () => {
    now = S.close + 7 * 86_400 + 1_800; // Wed 2026-12-02, 16:30 ET: inside (C, C + 2 h]
    expect(inTradingWindow(now)).toBe(false);
    feed.latest = { ...feed.latest, roundId: (3n << 64n) | 1n, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([`feedPhaseChange:${S.clFeed}:warn`]);
    now += 5_400; // the end of the settle window, and on into the night: still raised
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    now += 36_000;
    feed.latest = { ...feed.latest, updatedAt: now - 60 };
    await feeds.run(ix);
    expect(await open()).toEqual([`feedPhaseChange:${S.clFeed}:warn`]);
  });
});

describe.skipIf(noPg())("feed reads at the head, apart from the safety checks", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  beforeAll(async () => {
    t = await freshDatabase();
    ix = await testCtx(t, scenarioReader());
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
  });
  afterAll(async () => {
    await t?.drop();
  });
  const keysOpen = async () =>
    (
      await t.sql`select key from alerts where source = 'monitor' and resolved_at is null and key like 'feed%'`
    )
      .map((r) => r.key)
      .sort();

  test("a proxy whose latestRoundData reverts raises feedUnreadable; it clears when the proxy answers", async () => {
    let answers = false;
    const clock = S.open + 3_600;
    ix.reader.block = async () => ({ hash: blockHash(S.lastBlock), timestamp: clock });
    const fc = {
      latest: async () =>
        answers
          ? { roundId: (1n << 64n) | 9n, answer: 19_000_000_000n, updatedAt: clock - 60 }
          : null,
      accessController: async () => ZERO,
      answersSince: async () => [],
    };
    const job = monitorJobs({ ...chain, feeds: fc } as never)[2] as ReturnType<
      typeof monitorJobs
    >[number];
    await job.run(ix);
    expect(await keysOpen()).toEqual([`feedUnreadable:${S.clFeed}`]);
    answers = true;
    await job.run(ix);
    expect(await keysOpen()).toEqual([]);
  });

  test("feed age is measured at the head's time, and a resyncing indexer does not walk the step window", async () => {
    const head = S.open + 3_600; // Wednesday, in the session
    const at = new Map<bigint, number>([
      [BigInt(S.lastBlock), head - 7 * 86_400], // the cursor: a week behind (a resync)
      [5_000n, head],
    ]);
    ix.reader.block = async (n) => ({ hash: blockHash(Number(n)), timestamp: at.get(n) ?? 0 });
    ix.heads = { primary: 5_000n, secondary: null };
    let walks = 0;
    const fc = {
      latest: async () => ({
        roundId: (1n << 64n) | 9n,
        answer: 19_000_000_000n,
        updatedAt: head - 72_001,
      }),
      accessController: async () => ZERO,
      answersSince: async () => {
        walks += 1;
        return [];
      },
    };
    const job = monitorJobs({ ...chain, feeds: fc } as never)[2] as ReturnType<
      typeof monitorJobs
    >[number];
    await job.run(ix);
    // Stale at the head's time (at the cursor's time the round would lie in the future); no step walk while the
    // cursor is 4,960 blocks behind the head.
    expect(await keysOpen()).toEqual([`feedStale:${S.clFeed}`]);
    expect(walks).toBe(0);
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    at.set(BigInt(S.lastBlock), head);
    await job.run(ix);
    expect(walks).toBe(1);
  });

  test("monitor.cheap keeps running while a feed walk is slow", async () => {
    ix.reader.block = async () => ({ hash: blockHash(S.lastBlock), timestamp: S.open + 3_600 });
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    let release = () => {};
    const hold = new Promise<void>((r) => {
      release = r;
    });
    let walking = false;
    const fc = {
      latest: async () => ({
        roundId: (1n << 64n) | 9n,
        answer: 19_000_000_000n,
        updatedAt: S.open,
      }),
      accessController: async () => ZERO,
      answersSince: async () => {
        walking = true;
        await hold;
        return [];
      },
    };
    await t.sql`delete from service_state where key = 'indexer.lastMonitor'`;
    const stop = startMonitor(ix, monitorJobs({ ...chain, feeds: fc } as never, 1_000));
    try {
      await waitFor(() => walking, "the feed walk to start");
      const ran = async () =>
        (
          await t.sql`select count(*)::int as n from service_state where key = 'indexer.lastMonitor'`
        )[0]?.n === 1;
      await waitFor(ran, "monitor.cheap to run while the walk is held", 10_000);
      expect(walking).toBe(true);
    } finally {
      release();
      await stop();
    }
  });
});

describe.skipIf(noPg())("the phase alert from the settlement records (spec §16)", () => {
  test("a day settled across an aggregator switch raises it with no live sighting; it clears after a day", async () => {
    const t = await freshDatabase();
    try {
      const ix = await testCtx(t, scenarioReader());
      installDerived(ix);
      await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
      // Settled with the old phase's round after the proxy moved to phase 2 (phase-end evidence).
      await t.sql`update close_settlements set latest_round_id = ${((2n << 64n) | 1n).toString()}::numeric`;
      const [row] =
        await t.sql`select extract(epoch from ts)::bigint::text as at from close_settlements`;
      const at = Number(row?.at);
      let clock = at + 3_600;
      ix.reader.block = async () => ({ hash: blockHash(S.lastBlock), timestamp: clock });
      const phase2 = {
        latest: async () => ({
          roundId: (2n << 64n) | 2n,
          answer: 19_000_000_000n,
          updatedAt: clock - 60,
        }),
        accessController: async () => ZERO,
        answersSince: async () => [],
      };
      const job = monitorJobs({ ...chain, feeds: phase2 } as never)[2] as ReturnType<
        typeof monitorJobs
      >[number];
      const alerts = async () =>
        (await t.sql`select key from alerts where source = 'monitor' and resolved_at is null`).map(
          (r) => r.key,
        );
      await job.run(ix); // the proxy's phase is read here for the earliest time: no live change
      expect(await alerts()).toEqual([`feedPhaseChange:${S.clFeed}`]);
      clock = at + 86_400;
      await job.run(ix);
      expect(await alerts()).toEqual([]);
    } finally {
      await t.drop();
    }
  });
});
