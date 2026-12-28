import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { calendar, chain as core, steps } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import {
  LISTED_BEFORE_OPEN,
  nextListingJob,
  pausedFindings,
  type SessionToken,
  skippedDays,
  unlistedSessions,
} from "../../src/monitor/next-listing.ts";
import { listAgeFindings, STEP_NOTICE, stepFindings } from "../../src/monitor/steps.ts";
import { A, SCENARIO as S, scenarioLogs, scenarioReader, testCtx } from "../support/index.ts";

const OPEN = 1_000_000;
const row = (o: Partial<SessionToken> = {}): SessionToken => ({
  token: A(1),
  ticker: "NVDA",
  dayId: 5,
  openTs: OPEN,
  closeTs: OPEN + 23_400,
  prevCloseTs: OPEN - 63_000,
  earlyClose: false,
  skipped: false,
  listed: false,
  since: 0,
  ...o,
});
const keys = (rows: SessionToken[], now: number, paused = false) =>
  unlistedSessions(rows, paused, now).map((f) => f.key);
const KEY = `nextDayUnlisted:${A(1)}:5`;

describe("what the guardian stopped", () => {
  test("a pause is said as long as it lasts", () => {
    expect(pausedFindings(false)).toEqual([]);
    expect(pausedFindings(true).map((f) => f.key)).toEqual(["listingPaused"]);
  });
  test("a skipped day is said from the time on at which a missing one would be", () => {
    const said = (r: SessionToken, now: number) => skippedDays([r], now).map((f) => f.key);
    const skipped = row({ skipped: true });
    expect(said(skipped, OPEN - LISTED_BEFORE_OPEN - 1)).toEqual([]);
    expect(said(skipped, OPEN - LISTED_BEFORE_OPEN)).toEqual([`daySkipped:${A(1)}:5`]);
    expect(said(skipped, OPEN + 23_400)).toEqual([]);
    expect(said(row(), OPEN)).toEqual([]);
    expect(said(row({ skipped: true, listed: true }), OPEN)).toEqual([]);
  });
});

describe("unlistedSessions", () => {
  test("from twelve hours before the open until the bell", () => {
    // Its markets trade only until the open, and the keeper lists at the latest 2.5 hours after the bell before.
    expect(LISTED_BEFORE_OPEN).toBe(12 * 3_600);
    expect(keys([row()], OPEN - LISTED_BEFORE_OPEN - 1)).toEqual([]);
    expect(keys([row()], OPEN - LISTED_BEFORE_OPEN)).toEqual([KEY]);
    expect(keys([row()], OPEN + 23_399)).toEqual([KEY]);
    expect(keys([row()], OPEN + 23_400)).toEqual([]);
    expect(keys([row({ listed: true })], OPEN)).toEqual([]);
  });

  test("not for what is left out on purpose", () => {
    expect(keys([row({ skipped: true })], OPEN)).toEqual([]);
    expect(keys([row()], OPEN, true)).toEqual([]);
    // An early close that nobody lists is the keeper's setting; one token without its day beside others is not.
    const early = row({ earlyClose: true });
    expect(keys([early, { ...early, token: A(2) }], OPEN)).toEqual([]);
    expect(keys([early, { ...early, token: A(2), listed: true }], OPEN)).toEqual([KEY]);
  });

  test("in the last hour before the open the day can no longer be listed, and the message says so", () => {
    const msg = (now: number) => unlistedSessions([row()], false, now)[0]?.msg;
    const inTime =
      "the next session opens in less than 12 hours and a listed token has no day in it";
    const over = "a listed token has no day in this session, and it can no longer be listed";
    expect([msg(OPEN - LISTED_BEFORE_OPEN), msg(OPEN - 3_601)]).toEqual([inTime, inTime]);
    expect([msg(OPEN - 3_600), msg(OPEN), msg(OPEN + 23_399)]).toEqual([over, over, over]);
  });

  test("a token that joined a moment ago gets a quarter of an hour, and none once listing has ended", () => {
    const before = OPEN - 7_200;
    expect(keys([row({ since: before })], before + 899)).toEqual([]);
    expect(keys([row({ since: before })], before + 900)).toEqual([KEY]);
    for (const since of [OPEN - 3_600, OPEN - 60, OPEN])
      expect(keys([row({ since })], OPEN + 5_000)).toEqual([]);
  });
});

const E18 = 10n ** 18n;
const said = (effectiveAt: number, next = E18): steps.StepState => ({
  uiMultiplier: E18,
  newUIMultiplier: next,
  effectiveAt: BigInt(effectiveAt),
});

describe("listAgeFindings", () => {
  const checks: steps.StepCheck[] = [
    { ticker: "NVDA", token: A(1), checkedUntil: "2027-02-26", source: "https://example.com" },
  ];
  const listed = [{ token: A(1), ticker: "NVDA" }];
  const day = (iso: string) => calendar.dayIdOf(iso);
  const on = (iso: string, chainId = 8_453, stocks = listed) =>
    listAgeFindings(stocks, day(iso) * 86_400 + 3_600, chainId, checks);

  test("a warn from 14 days before, a new one each day, and critical once the date has passed", () => {
    expect(on("2027-02-11")).toEqual([]);
    for (const [iso, code] of [
      ["2027-02-12", "stepListEnds"],
      ["2027-02-13", "stepListEnds"],
      ["2027-02-26", "stepListEnds"],
      ["2027-02-27", "stepListEnded"],
      ["2027-02-28", "stepListEnded"],
    ] as const)
      expect(on(iso).map((f) => [f.code, f.key, f.once])).toEqual([
        [code, `${code}:${A(1)}:${day(iso)}`, true],
      ]);
    expect(on("2027-02-12")[0]?.msg).toContain("NVDA are checked only until 2027-02-26");
  });

  test("core's own list for Base: each launch stock is named two weeks before its date ends, once a day", () => {
    const real = steps.stepChecksOf(8_453);
    for (const { ticker, token } of core.LAUNCH_STOCKS) {
      const until = steps.stepCheckOf(token, real)?.checkedUntil as string;
      const at = (days: number) =>
        listAgeFindings([{ token, ticker }], (day(until) + days) * 86_400 + 3_600, 8_453, real);
      expect([ticker, at(-15).length]).toEqual([ticker, 0]);
      for (const d of [-14, -1, 0]) expect(at(d).map((f) => f.code)).toEqual(["stepListEnds"]);
      for (const d of [1, 30]) expect(at(d).map((f) => f.code)).toEqual(["stepListEnded"]);
    }
  });

  test("a stock without an entry is critical on the live chain, and nothing on another one", () => {
    const other = [{ token: A(9), ticker: "NEW" }];
    expect(on("2027-01-01", 8_453, other).map((f) => f.code)).toEqual(["stepListEnded"]);
    expect(on("2027-01-01", 31_337, other)).toEqual([]);
  });
});

describe("stepFindings", () => {
  // Fri 2026-12-11 is the ex-day, between two ordinary sessions.
  const session = (iso: string) => calendar.sessionFor(iso) as calendar.Session;
  const [thu, fri, mon] = ["2026-12-10", "2026-12-11", "2026-12-14"].map(session) as [
    calendar.Session,
    calendar.Session,
    calendar.Session,
  ];
  const exDays: steps.ExDay[] = [
    { ticker: "NVDA", token: A(1), day: fri.iso, kind: "dividend", source: "https://example.com" },
  ];
  const of = (s: calendar.Session, prevCloseTs: number, o: Partial<SessionToken> = {}) =>
    row({ dayId: s.dayId, openTs: s.openTs, closeTs: s.closeTs, prevCloseTs, ...o });
  const week = (o: Partial<SessionToken> = {}) => [
    of(thu, thu.openTs - 63_000, { listed: true }),
    of(fri, thu.closeTs, o),
    of(mon, fri.closeTs),
  ];
  const OLD = said(thu.openTs - 90 * 86_400);
  const run = (rows: SessionToken[], state: steps.StepState | null, now: number, list = exDays) =>
    stepFindings(rows, new Map([[A(1), state]]), now, list);
  const PENDING = `multiplierPending:${A(1)}:${fri.dayId}`;

  test("a known ex-day: once from eight days before the open on, every hour from a day before the bell on", () => {
    const at = (now: number) => run(week(), OLD, now).findings.map((f) => [f.key, f.once]);
    expect(at(fri.openTs - STEP_NOTICE - 1)).toEqual([]);
    expect(at(fri.openTs - STEP_NOTICE)).toEqual([[PENDING, true]]);
    expect(at(thu.closeTs - 86_401)).toEqual([[PENDING, true]]);
    expect(at(thu.closeTs - 86_400)).toEqual([[PENDING, false]]);
    expect(at(fri.openTs - 3_601)).toEqual([[PENDING, false]]);
    // Nobody can list it any more.
    expect(at(fri.openTs - 3_600)).toEqual([]);
    const [f] = run(week(), OLD, thu.openTs).findings;
    expect(f?.msg).toContain("NVDA is ahead, and its day 2026-12-11 is not skipped");
    expect(f?.detail).toMatchObject({
      by: "list",
      exDay: fri.iso,
      skipBefore: new Date(thu.closeTs * 1_000).toISOString(),
    });
  });

  test("a skip ends it, and the applied step asks for the way back, once", () => {
    const skipped = week({ skipped: true });
    const step = thu.closeTs + 15_354; // 20:15:54 ET
    expect(run(skipped, OLD, step - 1).findings).toEqual([]);
    const { findings } = run(skipped, said(step), step);
    expect(findings.map((f) => [f.key, f.once])).toEqual([[`${PENDING}:applied`, true]]);
    expect(findings[0]?.msg).toContain("--unskip");
    expect(run(skipped, said(step), fri.openTs - 3_600).findings).toEqual([]);
    // Without a skip the applied step is no matter any more.
    expect(run(week(), said(step), step).findings).toEqual([]);
  });

  test("a day that somebody listed before the step is named until it opens", () => {
    const listed = week({ listed: true });
    const { findings } = run(listed, OLD, fri.openTs - 1);
    expect(findings.map((f) => [f.key, f.once])).toEqual([[PENDING, false]]);
    expect(findings[0]?.msg).toContain("is listed already");
    expect(run(listed, OLD, fri.openTs).findings).toEqual([]);
  });

  test("a step that has not come by the bell of its day holds the next session", () => {
    expect(run(week().slice(2), OLD, fri.closeTs + 1).findings.map((f) => f.key)).toEqual([
      `multiplierPending:${A(1)}:${mon.dayId}`,
    ]);
  });

  test("what the token itself has pending names the earliest session that it voids", () => {
    const find = (at: number) =>
      run(week(), said(at, 2n * E18), thu.openTs - 60, []).findings.map((f) => [
        f.key,
        f.detail?.by,
      ]);
    expect(find(thu.closeTs + 3_601)).toEqual([[PENDING, "token"]]);
    expect(find(fri.closeTs + 3_600)).toEqual([[PENDING, "token"]]);
    expect(find(mon.closeTs + 3_601)).toEqual([]);
  });

  test("a token that does not answer: a known day still counts before its eve, and nothing is over", () => {
    const early = run(week(), null, thu.openTs);
    expect(early.findings.map((f) => f.key)).toEqual([PENDING]);
    const late = run(week(), null, thu.closeTs + 1);
    expect(late.findings).toEqual([]);
    expect(late.unmeasured).toContain(PENDING);
    expect(late.unmeasured).toContain(`${PENDING}:applied`);
  });

  test("the day that waits for its step is no missed listing; fifteen minutes after the step it is one", () => {
    const missed = (state: steps.StepState | null, now: number) =>
      unlistedSessions([week()[1] as SessionToken], false, now, new Map([[A(1), state]]), exDays);
    const step = fri.openTs - 30_000;
    expect(missed(OLD, step)).toEqual([]);
    expect(missed(null, step)).toEqual([]);
    expect(missed(said(step), step + 899)).toEqual([]);
    expect(missed(said(step), step + 900)).toHaveLength(1);
    // It came when nobody could list the day any more.
    expect(missed(said(fri.openTs), fri.openTs + 5_000)).toEqual([]);
  });
});

describe.skipIf(noPg())("the monitor's check of the next session", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  let now = 0;
  const NEXT = 30_000; // a day id of its own
  const open = 2_592_000_000 + 52_200;
  const job = nextListingJob({});
  const alerts = async () =>
    (
      await t.sql`select key, severity from alerts where resolved_at is null and code = 'nextDayUnlisted'`
    ).map((r) => `${r.key}:${r.severity}`);

  beforeAll(async () => {
    t = await freshDatabase();
    const base = scenarioReader();
    ix = await testCtx(t, base);
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    ix.reader = { ...base, block: async (n) => ({ ...(await base.block(n)), timestamp: now }) };
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    await t.sql`insert into calendar_days (day_id, open_ts, close_ts, onchain)
      values (${NEXT}, to_timestamp(${open}), to_timestamp(${open + 23_400}), true)`;
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("raises a critical alert twelve hours before the open, and ends it when the day is listed", async () => {
    now = open - LISTED_BEFORE_OPEN - 10;
    await job.run(ix);
    expect(await alerts()).toEqual([]);
    now += 10;
    // A database that is behind the chain may only lack the listing: it raises nothing.
    ix.heads = { primary: BigInt(S.lastBlock) + 10_000n, secondary: null };
    await job.run(ix);
    expect(await alerts()).toEqual([]);
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    await job.run(ix);
    expect(await alerts()).toEqual([`nextDayUnlisted:${S.token}:${NEXT}:critical`]);

    // And it ends nothing.
    ix.heads = { primary: BigInt(S.lastBlock) + 10_000n, secondary: null };
    now = open - 60;
    await job.run(ix);
    expect(await alerts()).toHaveLength(1);
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };

    await t.sql`insert into listings (tx, log_index, block, block_hash, ts, token, day_id, ref_price8, multiplier,
        ref_round_id, markets, skipped)
      select decode(repeat('ab', 32), 'hex'), 0, block, block_hash, ts, token, ${NEXT}, ref_price8, multiplier,
        ref_round_id, markets, skipped from listings limit 1`;
    await job.run(ix);
    expect(await alerts()).toEqual([]);
    await t.sql`delete from listings where day_id = ${NEXT}`;
  });

  test("a step that the token has pending is raised from the token's own words, and a failed read ends nothing", async () => {
    const pending = async () =>
      (
        await t.sql`select key, severity from alerts where resolved_at is null and code = 'multiplierPending'`
      ).map((r) => `${r.key}:${r.severity}`);
    now = open - 86_400;
    let answer: () => steps.StepState = () => said(open, 2n * E18);
    const blocks: bigint[] = [];
    const withSteps = nextListingJob({
      steps: async (_token, block) => {
        blocks.push(block);
        return answer();
      },
    });
    await withSteps.run(ix);
    const key = `multiplierPending:${S.token}:${NEXT}:warn`;
    expect(await pending()).toEqual([key]);
    expect(new Set(blocks)).toEqual(new Set([BigInt(S.lastBlock)]));
    answer = () => {
      throw new Error("no answer");
    };
    await expect(withSteps.run(ix)).rejects.toThrow("no answer");
    expect(await pending()).toEqual([key]);
    answer = () => said(1);
    await withSteps.run(ix);
    expect(await pending()).toEqual([]);
  });

  test("the date of the list: one open alert a day, over once it is renewed; a stock off the list needs none", async () => {
    const open_ = async () =>
      (
        await t.sql`select key, severity from alerts where resolved_at is null and code like 'stepList%'`
      ).map((r) => `${r.key}:${r.severity}`);
    const until = (iso: string) =>
      nextListingJob(
        {},
        [],
        [{ ticker: "NVDA", token: S.token, checkedUntil: iso, source: "https://example.com" }],
      ).run(ix);
    now = calendar.dayIdOf("2027-02-20") * 86_400;
    await until("2027-02-26");
    now += 86_400;
    await until("2027-02-26");
    const today = calendar.dayIdOf("2027-02-21");
    expect(await open_()).toEqual([`stepListEnds:${S.token}:${today}:warn`]);
    await until("2027-02-20");
    expect(await open_()).toEqual([`stepListEnded:${S.token}:${today}:critical`]);
    await t.sql`update assets set listed = false`;
    await until("2027-02-20");
    expect(await open_()).toEqual([]);
    await t.sql`update assets set listed = true`;
    await until("2027-05-28");
    expect(await open_()).toEqual([]);
  });

  test("a skip and a pause count, as they are stored", async () => {
    now = open;
    await job.run(ix);
    expect(await alerts()).toHaveLength(1);
    await t.sql`update calendar_days set skipped = ${JSON.stringify([S.token])}::text::jsonb where day_id = ${NEXT}`;
    await job.run(ix);
    expect(await alerts()).toEqual([]);
    await t.sql`update calendar_days set skipped = '[]' where day_id = ${NEXT}`;
    for (const [n, paused] of [true, false].entries()) {
      await t.sql`insert into config_events (tx, log_index, block, block_hash, ts, contract, kind, args)
        select decode(repeat('cd', 32), 'hex'), ${n}, ${S.lastBlock}, block_hash, ts, contract, 'ListingPaused',
          ${JSON.stringify({ paused })}::text::jsonb from config_events limit 1`;
      await job.run(ix);
      expect(await alerts()).toHaveLength(paused ? 0 : 1);
    }
  });
});
