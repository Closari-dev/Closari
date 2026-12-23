import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { setState } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { createApp } from "../../src/app.ts";
import { MONITOR_STALE_S, watchMonitor } from "../../src/monitor-watch.ts";
import { call, testDeps } from "../support.ts";

describe.skipIf(noPg())(
  "monitorStale: a monitor that has stopped does not pass for one with nothing to say",
  () => {
    let t: TestDb;
    const START = 1_798_000_000;
    let now = START;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.drop();
    });
    beforeEach(async () => {
      now = START;
      await t.sql`delete from service_state`;
      await t.sql`delete from api_alerts`;
    });
    /** The two loops of the monitor whose silence matters, as each leaves its mark. */
    const ran = async (at: { checks?: number; timelock?: number }) => {
      if (at.checks !== undefined) await setState(t.sql, "indexer.lastMonitor", at.checks);
      if (at.timelock !== undefined) {
        await setState(t.sql, "indexer.timelock", { scanned: 1 });
        await t.sql`update service_state set updated_at = to_timestamp(${at.timelock}) where key = 'indexer.timelock'`;
      }
    };
    const deps = () => testDeps(t.sql, { now: () => now });
    const open = async () =>
      (
        await t.sql`select msg from api_alerts where key = 'monitorStale' and resolved_at is null`
      ).map((r) => r.msg as string);

    test("raised once a loop's last run is more than 5 minutes old, and cleared when it runs again", async () => {
      const check = watchMonitor(deps());
      await ran({ checks: START, timelock: START });
      now = START + MONITOR_STALE_S;
      await check();
      expect(await open()).toEqual([]);
      now += 1;
      await ran({ timelock: now });
      await check();
      expect(await open()).toEqual([
        "No completed run of the monitor's checks for 5 minutes: a missing alert means nothing now.",
      ]);
      await ran({ checks: now });
      await check();
      expect(await open()).toEqual([]);
    });

    test("the timelock's loop counts by itself: the other checks may go on while it stands still", async () => {
      const check = watchMonitor(deps());
      await ran({ timelock: START });
      now = START + 12 * 60;
      await ran({ checks: now });
      await check();
      expect(await open()).toEqual([
        "No completed run of the timelock's watch for 12 minutes: a missing alert means nothing now.",
      ]);
    });

    test("a monitor that has never run counts from the API's start", async () => {
      const check = watchMonitor(deps());
      now = START + MONITOR_STALE_S;
      await check();
      expect(await open()).toEqual([]);
      now += 60;
      await check();
      expect(await open()).toEqual([
        "No completed run of the monitor's checks for 6 minutes and of the timelock's watch for 6 minutes: a missing alert means nothing now.",
      ]);
    });

    test("an alert left open by an earlier run of the API is cleared", async () => {
      const d = deps();
      await d.alerts.raise("monitorStale", "monitorStale", "from before");
      await ran({ checks: now, timelock: now });
      await watchMonitor(d)();
      expect(await open()).toEqual([]);
    });

    test("/v1/status gives the age of both, null before their opening run", async () => {
      const ages = async () => {
        const res = await call(createApp(deps()), "/v1/status");
        const { indexer } = ((await res.json()) as { data: { indexer: Record<string, unknown> } })
          .data;
        return [indexer.monitorAgeSeconds, indexer.timelockWatchAgeSeconds];
      };
      expect(await ages()).toEqual([null, null]);
      await ran({ checks: START - 20, timelock: START - 7 });
      expect(await ages()).toEqual([20, 7]);
    });

    test("/v1/status says in one word, at its start, what is wrong", async () => {
      const said = async () => {
        const text = await (await call(createApp(deps()), "/v1/status")).text();
        return /^\{"data":\{"health":"([^"]*)"/.exec(text)?.[1]?.split(",");
      };
      expect(await said()).toEqual(expect.arrayContaining(["indexOld", "monitorStale"]));
      await ran({ checks: START, timelock: START });
      const d = deps();
      await d.alerts.raise("lateSettlement", "lateSettlement:x", "m");
      await d.alerts.raise("secondaryRpcDown", "secondaryRpcDown", "m");
      const now_ = await said();
      expect(now_).toContain("lateSettlement");
      expect(now_).not.toContain("monitorStale");
      expect(now_).not.toContain("secondaryRpcDown");
    });
  },
);
