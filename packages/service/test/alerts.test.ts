import { describe, expect, test } from "bun:test";
import { AlertBook, type AlertRow, type AlertStore, createAlerts } from "../src/alerts.ts";
import { jsonLogger } from "../src/log.ts";

function memoryStore() {
  const rows = new Map<string, AlertRow & { resolved: boolean; count: number }>();
  const store: AlertStore = {
    async upsert(a) {
      const prev = rows.get(a.key);
      rows.set(a.key, {
        ...a,
        resolved: false,
        count: (prev && !prev.resolved ? prev.count : 0) + 1,
      });
    },
    async resolve(key) {
      const r = rows.get(key);
      if (r) r.resolved = true;
    },
    async open(source) {
      return [...rows.values()].filter((r) => !r.resolved && r.source === source).map((r) => r.key);
    },
  };
  return { rows, store };
}

describe("AlertBook", () => {
  test("stores every raise, logs and posts at most once an hour per key", async () => {
    const posts: unknown[] = [];
    let now = 0;
    const sink = createAlerts({
      log: () => {},
      webhookUrl: "https://hook.example",
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }) as typeof fetch,
      clock: () => now,
    });
    const m = memoryStore();
    const book = new AlertBook(sink, m.store, "monitor", () => {});
    await book.raise("i1", "i1:0xm", "critical", "I1 broken", { market: "0xm" });
    await book.raise("i1", "i1:0xm", "critical", "I1 broken");
    now += 3_600;
    await book.raise("i1", "i1:0xm", "critical", "I1 broken");
    await Bun.sleep(0);
    expect(m.rows.get("i1:0xm")?.count).toBe(3);
    expect(posts.length).toBe(2);
    expect(posts[0]).toMatchObject({ alert: "i1:0xm", code: "i1", severity: "critical" });
  });

  test("settle resolves this source's keys under a prefix that are no longer active", async () => {
    const m = memoryStore();
    const book = new AlertBook(createAlerts({ log: () => {} }), m.store, "monitor", () => {});
    await book.raise("i1", "i1:a", "critical", "x");
    await book.raise("i1", "i1:b", "critical", "x");
    await book.raise("headGap", "headGap", "warn", "x");
    await book.settle("i1:", new Set(["i1:b"]));
    expect(await m.store.open("monitor")).toEqual(["i1:b", "headGap"]);
  });

  test("a failing store is logged by name and the alert still reaches the log", async () => {
    const lines: string[] = [];
    const log = jsonLogger((l) => lines.push(l));
    const bad: AlertStore = {
      upsert: async () => {
        throw new TypeError("db down at postgres://u:p@host/db");
      },
      resolve: async () => {},
      open: async () => [],
    };
    await new AlertBook(createAlerts({ log }), bad, "indexer", log).raise("k", "k", "warn", "m");
    expect(lines.some((l) => l.includes('"alert store failed"') && l.includes("TypeError"))).toBe(
      true,
    );
    expect(lines.some((l) => l.includes('"alert":"k"'))).toBe(true);
    expect(lines.join("\n")).not.toContain("postgres://");
  });
});
