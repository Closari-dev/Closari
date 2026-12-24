import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { steps } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import type { IndexerCtx } from "../../src/context.ts";
import { installDerived } from "../../src/derived/install.ts";
import { ingestPage } from "../../src/ingest.ts";
import { type OpenDay, pauseFinding, pausesJob } from "../../src/monitor/pauses.ts";
import { A, SCENARIO as S, scenarioLogs, scenarioReader, testCtx } from "../support/index.ts";

const E18 = 10n ** 18n;
const HOUR = 3_600;
const said = (effectiveAt = 0, now = E18, next = now): steps.StepState => ({
  uiMultiplier: now,
  newUIMultiplier: next,
  effectiveAt: BigInt(effectiveAt),
});
const iso = (ts: number) => new Date(ts * 1_000).toISOString();

describe("pauseFinding", () => {
  const day: OpenDay = {
    token: A(1),
    ticker: "NVDA",
    dayId: S.day,
    createdTs: S.open - 17 * HOUR,
    openTs: S.open,
    closeTs: S.close,
    multiplier: E18,
    markets: [A(2), A(3)],
  };
  const since = S.open - 10 * HOUR;
  const find = (now: number, s = said(), at: number | null = since, exDays: steps.ExDay[] = []) =>
    pauseFinding(day, { since: at, steps: s }, now, exDays);

  test("before the open: which stock, since when, and by when and until when the guardian can void", () => {
    const f = find(since + 60);
    expect(f).toMatchObject({
      code: "oraclePausedTrading",
      key: `oraclePausedTrading:${A(1)}:${S.day}`,
      detail: {
        ticker: "NVDA",
        since: iso(since),
        voidBy: iso(since + 3 * HOUR),
        voidUntil: iso(S.open),
        markets: [A(2), A(3)],
      },
    });
    for (const part of ["NVDA", iso(since), iso(since + 3 * HOUR), iso(S.open)])
      expect(f?.msg).toContain(part);
    expect(f?.msg).toContain("void its 2 markets by");
    const single = { ...day, markets: [A(2)] };
    expect(pauseFinding(single, { since, steps: said() }, since + 60, [])?.msg).toContain(
      "void its market by",
    );
    // Close to the open there are no three hours left.
    expect(find(S.open - 60, said(), S.open - HOUR)?.detail?.voidBy).toBe(iso(S.open));
    expect(find(since + 60, said(), null)).toBeNull();
  });

  test("from the open on nobody can act: a warn", () => {
    expect(find(S.open - 1)?.code).toBe("oraclePausedTrading");
    expect(find(S.open)?.code).toBe("oraclePaused");
    expect(find(S.close + 60)?.code).toBe("oraclePaused");
  });

  test("a step that voids the day anyway asks for no void", () => {
    const next = 2n * E18;
    for (const s of [
      said(since, next),
      said(S.close + HOUR, E18, next),
      said(day.createdTs, E18, next),
    ]) {
      const f = find(since + 60, s);
      expect(f?.code).toBe("oraclePaused");
      expect(f?.msg).toContain("the guardian does not void it");
    }
    for (const s of [said(S.close + HOUR + 1, E18, next), said(day.createdTs - 1, E18, next)])
      expect(find(since + 60, s)?.code).toBe("oraclePausedTrading");
  });

  test("on a known ex-day whose step has not come, the message says to look first", () => {
    const ex = { ticker: "NVDA", token: A(1), kind: "dividend", source: "https://example.com" };
    const exDays = [{ ...ex, day: new Date(S.day * 86_400_000).toISOString().slice(0, 10) }];
    const f = find(since + 60, said(), since, exDays as steps.ExDay[]);
    expect(f?.code).toBe("oraclePausedTrading");
    expect(f?.msg).toContain("A step is expected for this day");
    expect(find(since + 60)?.msg).not.toContain("A step is expected");
  });
});

describe.skipIf(noPg())("the monitor's check of paused tokens", () => {
  let t: TestDb;
  let ix: IndexerCtx;
  let now = 0;
  let paused: () => boolean = () => false;
  let multiplier = E18;
  const asked = new Set<string>();
  const job = () =>
    pausesJob(
      {
        oraclePaused: async (token) => {
          asked.add(token);
          return token === S.token && paused();
        },
        steps: async () => said(0, multiplier),
      },
      [],
    );
  const alerts = async () =>
    (
      await t.sql`select code, severity, detail->>'since' as since from alerts
        where resolved_at is null and code like 'oraclePaused%' order by code`
    ).map((r) => `${r.code}:${r.severity}:${r.since}`);

  beforeAll(async () => {
    t = await freshDatabase();
    const base = scenarioReader();
    ix = await testCtx(t, base);
    installDerived(ix);
    await ingestPage(ix, { from: 1n, to: BigInt(S.lastBlock), logs: scenarioLogs() });
    ix.reader = { ...base, block: async (n) => ({ ...(await base.block(n)), timestamp: now }) };
    ix.heads = { primary: BigInt(S.lastBlock), secondary: null };
    // As before the settlement of the day.
    await t.sql`update markets set state = 0`;
    const [m] = await t.sql`select multiplier::text as m from markets limit 1`;
    multiplier = BigInt(m?.m as string);
  });
  afterAll(async () => {
    await t?.drop();
  });

  test("critical while the markets trade, a warn from the open on, over when the pause ends", async () => {
    const start = S.open - 5 * HOUR;
    now = start;
    await job().run(ix);
    expect([asked.has(S.token), await alerts()]).toEqual([true, []]);
    paused = () => true;
    await job().run(ix);
    // After a restart the time is still the one of the start.
    now = start + HOUR;
    await job().run(ix);
    const critical = `oraclePausedTrading:critical:${iso(start)}`;
    expect(await alerts()).toEqual([critical]);
    // A token that does not answer ends nothing.
    paused = () => {
      throw new Error("no answer");
    };
    await expect(job().run(ix)).rejects.toThrow("no answer");
    expect(await alerts()).toEqual([critical]);
    paused = () => true;
    now = S.open;
    await job().run(ix);
    expect(await alerts()).toEqual([`oraclePaused:warn:${iso(start)}`]);
    paused = () => false;
    await job().run(ix);
    expect(await alerts()).toEqual([]);
    // A second pause has a time of its own.
    paused = () => true;
    now = S.open + 60;
    await job().run(ix);
    expect(await alerts()).toEqual([`oraclePaused:warn:${iso(now)}`]);
  });

  test("markets with a result, voided by the guardian for example, end the alert", async () => {
    now = S.open - 60;
    await job().run(ix);
    expect(await alerts()).toHaveLength(1);
    await t.sql`update markets set state = 2`;
    await job().run(ix);
    expect(await alerts()).toEqual([]);
  });
});
