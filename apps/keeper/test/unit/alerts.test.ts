import { describe, expect, test } from "bun:test";
import { createAlerts, jsonLogger } from "@closari/service";

describe("alerts", () => {
  test("logs at error, posts to the webhook, and rate limits a key to once an hour", async () => {
    const lines: string[] = [];
    const posts: unknown[] = [];
    let now = 1_000;
    const fetchFn = (async (_u: string | URL | Request, init?: RequestInit) => {
      posts.push(JSON.parse(String(init?.body)));
      return new Response("ok");
    }) as typeof fetch;
    const a = createAlerts({
      log: jsonLogger((l) => lines.push(l)),
      webhooks: { warn: "https://hook.example" },
      fetch: fetchFn,
      clock: () => now,
    });
    expect(a.raise("reserved", null, "keeper balance low", { reserved: 5n })).toBe(true);
    expect(a.raise("reserved", null, "keeper balance low")).toBe(false);
    now += 3_600;
    expect(a.raise("reserved", null, "keeper balance low")).toBe(true);
    await Bun.sleep(0);
    expect(posts.length).toBe(2);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      level: "error",
      msg: "keeper balance low",
      alert: "reserved",
      reserved: "5",
    });
  });

  test("once keys fire a single time", () => {
    const a = createAlerts({ log: () => {}, clock: () => 0 });
    expect(a.raise("dayVoid", "x:1", "void", {}, { once: true })).toBe(true);
    expect(a.raise("dayVoid", "x:1", "void", {}, { once: true })).toBe(false);
    expect(a.sent.map((s) => s.key)).toEqual(["dayVoid:x:1"]);
  });

  test("a failing webhook is logged by error name only, never thrown", async () => {
    const lines: string[] = [];
    const a = createAlerts({
      log: jsonLogger((l) => lines.push(l)),
      webhooks: { warn: "https://hook.example/T0/SECRET" },
      fetch: (async () => {
        throw new TypeError("fetch to https://hook.example/T0/SECRET failed");
      }) as unknown as typeof fetch,
      clock: () => 0,
    });
    a.raise("reserved", null, "m");
    await Bun.sleep(5);
    const failed = lines.find((l) => l.includes("alert webhook failed"));
    expect(failed).toBeDefined();
    expect(JSON.parse(failed as string)).toMatchObject({ alert: "reserved", error: "TypeError" });
    expect(lines.some((l) => l.includes("SECRET"))).toBe(false);
  });
});
