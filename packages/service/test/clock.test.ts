// Whether the chain is on time, told apart from this server's own clock.
import { afterEach, describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { boundaryPassed, RealClock, secondsLate } from "../src/index.ts";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});
/** A web server whose Date header is `ahead` seconds from this computer's clock; null: it names none. */
function server(ahead: number | null) {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      const headers: Record<string, string> =
        ahead === null
          ? { date: "" }
          : { date: new Date(Date.now() + ahead * 1_000).toUTCString() };
      return new Response("{}", { headers });
    },
  });
  stops.push(() => s.stop(true));
  return `http://127.0.0.1:${s.port}/v2/secret`;
}
const clockOf = async (...ahead: (number | null)[]) => {
  const c = new RealClock({ urls: ahead.map(server) });
  await c.refresh();
  return c;
};

describe("RealClock", () => {
  test("real time is what the RPCs' web servers say, whatever this computer's clock says", async () => {
    const c = await clockOf(27, 28);
    expect(Math.round((c.offsetMs as number) / 1_000)).toBeWithin(26, 30);
    expect(c.seconds() - Math.floor(Date.now() / 1_000)).toBeWithin(26, 30);
  });
  test("without an answer, or with two that differ, nothing is known and this clock counts", async () => {
    for (const c of [await clockOf(null), await clockOf(0, 60), await clockOf()]) {
      expect(c.offsetMs).toBeNull();
      expect(Math.abs(c.seconds() - Date.now() / 1_000)).toBeLessThan(2);
    }
    const down = new RealClock({ urls: ["http://127.0.0.1:1"] });
    await down.refresh();
    expect(down.offsetMs).toBeNull();
  });
  test("it is asked again only when the answer is old", async () => {
    let t = 1_000_000_000_000;
    let asked = 0;
    const s = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        asked++;
        return new Response("{}", { headers: { date: new Date(t).toUTCString() } });
      },
    });
    stops.push(() => s.stop(true));
    const c = new RealClock({ urls: [`http://127.0.0.1:${s.port}`], now: () => t });
    await Promise.all([c.refresh(), c.refresh()]);
    await c.refresh();
    expect(asked).toBe(1);
    t += 300_000;
    await c.refresh();
    expect(asked).toBe(2);
  });
});

test("the end of trading and the close that are over, or a minute away, and not yet there on the chain", () => {
  const s = calendar.sessionFor("2026-12-28") as calendar.Session;
  expect(boundaryPassed(s.openTs - 30, s.openTs + 5)).toBe("open");
  expect(boundaryPassed(s.openTs - 90, s.openTs - 50)).toBe("open");
  expect(boundaryPassed(s.openTs - 200, s.openTs - 100)).toBeNull();
  expect(boundaryPassed(s.openTs, s.openTs + 40)).toBeNull();
  expect(boundaryPassed(s.closeTs - 1, s.closeTs + 20)).toBe("close");
  // Christmas Day has no session.
  expect(boundaryPassed(s.openTs - 3 * 86_400 - 30, s.openTs - 3 * 86_400 + 5)).toBeNull();
  expect([secondsLate(100, 112), secondsLate(100, 98)]).toEqual([12, 0]);
});
