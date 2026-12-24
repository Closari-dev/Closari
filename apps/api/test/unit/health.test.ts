import { describe, expect, test } from "bun:test";
import { healthOf } from "../../src/health.ts";

const NOW = 1_798_000_000;
const well = {
  now: NOW,
  chainId: 4663,
  headAt: NOW - 1,
  indexedAt: NOW - 2,
  runs: { checks: NOW - 10, timelock: NOW - 20 },
  open: [] as { code: string; severity: string }[],
};
const health = (o: Partial<typeof well> | Record<string, unknown> = {}) =>
  healthOf({ ...well, ...o } as typeof well);

describe("healthOf", () => {
  test("ok: fresh blocks, a monitor that runs, nothing critical", () => {
    expect(health()).toBe("ok");
    expect(health({ open: [{ code: "rpcDown", severity: "warn" }] })).toBe("ok");
  });

  test("each limit, to the second", () => {
    expect(health({ headAt: NOW - 120, indexedAt: NOW - 300 })).toBe("ok");
    expect(health({ headAt: NOW - 121 })).toBe("headOld");
    expect(health({ indexedAt: NOW - 301 })).toBe("indexOld");
    expect(health({ runs: { checks: NOW - 300, timelock: NOW - 300 } })).toBe("ok");
    expect(health({ runs: { checks: NOW - 301, timelock: NOW } })).toBe("monitorStale");
    expect(health({ runs: { checks: NOW, timelock: NOW - 301 } })).toBe("monitorStale");
  });

  test("what is not known is not ok", () => {
    expect(health({ headAt: null, indexedAt: null, runs: { checks: null, timelock: null } })).toBe(
      "headOld,indexOld,monitorStale",
    );
  });

  test("the open critical alerts by their codes, each once", () => {
    const open = ["lateSettlement", "lateSettlement", "nextDayUnlisted", "monitorStale"].map(
      (code) => ({ code, severity: "critical" }),
    );
    expect(health({ open, runs: { checks: null, timelock: NOW } })).toBe(
      "monitorStale,lateSettlement,nextDayUnlisted",
    );
  });

  test("a planned change that waits in the timelock is no fault; a timelock without a delay is", () => {
    const critical = (code: string) => ({ code, severity: "critical" });
    expect(health({ open: [critical("timelockProposed")] })).toBe("ok");
    expect(health({ open: [critical("guardianVoid")] })).toBe("ok");
    expect(health({ open: [critical("stepListEnded")] })).toBe("ok");
    expect(health({ open: [critical("depositsClosed")] })).toBe("ok");
    expect(health({ open: [critical("timelockProposed"), critical("timelockNoDelay")] })).toBe(
      "timelockNoDelay",
    );
  });

  test("anvil's time is not judged, its silence is", () => {
    expect(health({ chainId: 31337, headAt: 5, indexedAt: 5 })).toBe("ok");
    expect(health({ chainId: 31337, headAt: null })).toBe("headOld");
  });
});
