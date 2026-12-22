import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import {
  LISTED_BEFORE_OPEN,
  nextListingJob,
  type SessionToken,
  unlistedSessions,
} from "../../src/monitor/next-listing.ts";
import { A, SCENARIO as S, scenarioLogs, scenarioReader, testCtx } from "../support/index.ts";

const OPEN = 1_000_000;
const row = (o: Partial<SessionToken> = {}): SessionToken => ({
  token: A(1),
  ticker: "NVDA",
  dayId: 5,
  openTs: OPEN,
  closeTs: OPEN + 23_400,
  earlyClose: false,
  skipped: false,
  listed: false,
  since: 0,
  ...o,
});
const keys = (rows: SessionToken[], now: number, paused = false) =>
  unlistedSessions(rows, paused, now).map((f) => f.key);
const KEY = `nextDayUnlisted:${A(1)}:5`;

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
