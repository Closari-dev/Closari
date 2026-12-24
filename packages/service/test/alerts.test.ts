import { describe, expect, jest, test } from "bun:test";
import type { AlertCode } from "../src/alert-codes.ts";
import { ALERT_CODES } from "../src/alert-codes.ts";
import {
  AlertBook,
  type AlertRow,
  type AlertStore,
  alertWebhooks,
  createAlerts,
} from "../src/alerts.ts";
import { envReader } from "../src/env.ts";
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
const parsed = (lines: string[]) => lines.map((l) => JSON.parse(l));

describe("AlertBook", () => {
  test("stores every raise, logs and posts at most once an hour per key", async () => {
    const posts: unknown[] = [];
    let now = 0;
    const sink = createAlerts({
      log: () => {},
      webhooks: { critical: "https://hook.example" },
      fetch: (async (_u: string | URL | Request, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response("ok");
      }) as typeof fetch,
      clock: () => now,
    });
    const m = memoryStore();
    const book = new AlertBook(sink, m.store, "monitor", () => {});
    await book.raise("i1", "i1:0xm", "I1 broken", { market: "0xm" });
    await book.raise("i1", "i1:0xm", "I1 broken");
    now += 3_600;
    await book.raise("i1", "i1:0xm", "I1 broken");
    await Bun.sleep(0);
    expect(m.rows.get("i1:0xm")).toMatchObject({ code: "i1", severity: "critical", count: 3 });
    expect(posts.length).toBe(2);
    expect(posts[0]).toMatchObject({ alert: "i1:0xm", code: "i1", severity: "critical" });
  });

  test("a key that does not start with its code is stored, logged and posted as it is", async () => {
    const m = memoryStore();
    const sink = createAlerts({ log: () => {} });
    const book = new AlertBook(sink, m.store, "monitor", () => {});
    await book.raise("recomputeMismatch", "recompute:0xt:5", "differs");
    expect(m.rows.get("recompute:0xt:5")?.code).toBe("recomputeMismatch");
    expect(sink.sent.map((s) => s.key)).toEqual(["recompute:0xt:5"]);
  });

  test("settle resolves this source's keys under a prefix that are no longer active", async () => {
    const m = memoryStore();
    const book = new AlertBook(createAlerts({ log: () => {} }), m.store, "monitor", () => {});
    await book.raise("i1", "i1:a", "x");
    await book.raise("i1", "i1:b", "x");
    await book.raise("headGap", "headGap", "x");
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
    const book = new AlertBook(createAlerts({ log }), bad, "indexer", log);
    await book.raise("noAssets", "noAssets", "m");
    expect(parsed(lines).map((l) => [l.level, l.msg, l.alert, l.error])).toEqual([
      ["warn", "alert store failed", "noAssets", "TypeError"],
      ["error", "m", "noAssets", undefined],
    ]);
    expect(lines.join("\n")).not.toContain("postgres://");
  });

  test("clear and settle never throw: a store failure is logged by name, and settle goes on after it", async () => {
    const lines: string[] = [];
    const m = memoryStore();
    let down: string | null = "i1:a";
    const flaky: AlertStore = {
      ...m.store,
      resolve: async (key) => {
        if (key === down) throw new TypeError("db down at postgres://u:p@host/db");
        await m.store.resolve(key);
      },
      open: async (source) => {
        if (down === "open") throw new TypeError("db down at postgres://u:p@host/db");
        return m.store.open(source);
      },
    };
    const log = jsonLogger((l) => lines.push(l));
    const book = new AlertBook(createAlerts({ log: () => {} }), flaky, "monitor", log);
    for (const k of ["i1:a", "i1:b"]) await book.raise("i1", k, "x");
    await book.settle("i1:", new Set());
    expect(await m.store.open("monitor")).toEqual(["i1:a"]);
    await book.clear("i1:a");
    down = "open";
    await book.settle("i1:", new Set());
    expect(parsed(lines).map((l) => [l.level, l.msg, l.alert, l.error])).toEqual([
      ["warn", "alert store failed", "i1:a", "TypeError"],
      ["warn", "alert store failed", "i1:a", "TypeError"],
      ["warn", "alert store failed", "i1:", "TypeError"],
    ]);
    expect(lines.join("\n")).not.toContain("postgres://");
    // The database is back: the next settle resolves what the failed ones left open.
    down = null;
    await book.settle("i1:", new Set());
    expect(await m.store.open("monitor")).toEqual([]);
  });
});

describe("the sink's routing", () => {
  const CRITICAL = "https://hook.example/critical/SECRET-C";
  const WARN = "https://hook.example/warn/SECRET-W";
  const BOTH = "https://hook.example/both/SECRET-B";

  function setup(env: Record<string, string>, answer?: () => Promise<Response>) {
    const posts: { url: string; body: Record<string, unknown> }[] = [];
    const lines: string[] = [];
    const sink = createAlerts({
      log: jsonLogger((l) => lines.push(l), "debug"),
      webhooks: alertWebhooks(envReader(env)),
      fetch: ((url: string, init?: RequestInit) => {
        posts.push({ url, body: JSON.parse(String(init?.body)) });
        return answer ? answer() : Promise.resolve(new Response("ok"));
      }) as unknown as typeof fetch,
      clock: () => 0,
      postAgainMs: [0, 0, 0],
    });
    /** One code of each severity. */
    const raiseEach = () => {
      expect(sink.raise("noDayFinal", "0xt:5", "a critical one", { dayId: 5 })).toBe(true);
      expect(sink.raise("reserved", null, "a warn one")).toBe(true);
      expect(sink.raise("proofLevelSameBlock", "0xt:5", "an info one")).toBe(true);
    };
    return { sink, posts, lines, raiseEach };
  }

  test("critical and warn post to their own webhook, info to none; the body has the code and severity", () => {
    const k = setup({
      ALERT_WEBHOOK_URL: BOTH,
      ALERT_WEBHOOK_URL_CRITICAL: CRITICAL,
      ALERT_WEBHOOK_URL_WARN: WARN,
    });
    k.raiseEach();
    const plain = k.posts.map((p) => {
      const { text: _t, content: _c, ...body } = p.body as Record<string, unknown>;
      return { ...p, body };
    });
    expect(plain).toEqual([
      {
        url: CRITICAL,
        body: {
          alert: "noDayFinal:0xt:5",
          code: "noDayFinal",
          severity: "critical",
          msg: "a critical one",
          dayId: 5,
        },
      },
      {
        url: WARN,
        body: { alert: "reserved", code: "reserved", severity: "warn", msg: "a warn one" },
      },
    ]);
    // Every alert is logged, posted or not.
    expect(parsed(k.lines).map((l) => [l.level, l.alert, l.code, l.severity])).toEqual([
      ["error", "noDayFinal:0xt:5", "noDayFinal", "critical"],
      ["error", "reserved", "reserved", "warn"],
      ["info", "proofLevelSameBlock:0xt:5", "proofLevelSameBlock", "info"],
    ]);
  });

  test("a chat's webhook shows it: `text` for Slack, `content` for Discord, with what to do", () => {
    const k = setup({ ALERT_WEBHOOK_URL: BOTH });
    k.sink.raise("noDayFinal", "0xt:5", "no final close");
    const body = k.posts[0]?.body as { text: string; content: string };
    expect(body.text).toBe(
      `CRITICAL: no final close\nWhat to do: ${ALERT_CODES.noDayFinal.action}\n(noDayFinal:0xt:5)`,
    );
    expect(body.content).toBe(body.text);
    // Discord refuses more than 2,000 characters. A long message is cut, what to do is not.
    k.sink.raise("reserved", null, "x".repeat(5_000));
    const long = String((k.posts[1]?.body as { text?: string } | undefined)?.text);
    expect(long.length).toBeLessThanOrEqual(1_900);
    expect(long).toStartWith("WARN: xxx");
    expect(long).toContain(`…\nWhat to do: ${ALERT_CODES.reserved.action}\n(reserved)`);
  });

  test.each([
    ["the shared one takes both", { ALERT_WEBHOOK_URL: BOTH }, [BOTH, BOTH]],
    [
      "warn falls back",
      { ALERT_WEBHOOK_URL: BOTH, ALERT_WEBHOOK_URL_CRITICAL: CRITICAL },
      [CRITICAL, BOTH],
    ],
    [
      "critical falls back",
      { ALERT_WEBHOOK_URL: BOTH, ALERT_WEBHOOK_URL_WARN: WARN },
      [BOTH, WARN],
    ],
    ["critical alone: warn posts nowhere", { ALERT_WEBHOOK_URL_CRITICAL: CRITICAL }, [CRITICAL]],
    ["none", {}, []],
  ] as [string, Record<string, string>, string[]][])("fallback: %s", (_, env, urls) => {
    const k = setup(env);
    k.raiseEach();
    expect(k.posts.map((p) => p.url)).toEqual(urls);
  });

  test.each([
    ["rejects", () => Promise.reject(new TypeError(`fetch to ${BOTH} failed`))],
    [
      "throws at once",
      () => {
        throw new TypeError(`fetch to ${BOTH} failed`);
      },
    ],
  ] as [string, () => Promise<Response>][])(
    "a post that %s is logged by error name and tried again; the URL never reaches a line",
    async (_, answer) => {
      const k = setup({ ALERT_WEBHOOK_URL: BOTH }, answer);
      k.sink.raise("reserved", null, "m");
      const warnings = () => parsed(k.lines).filter((l) => l.level === "warn");
      // The tries are timed. A busy machine needs longer for them, and a fifth one must not follow.
      for (let i = 0; i < 200 && warnings().length < 4; i++) await Bun.sleep(10);
      await Bun.sleep(20);
      const failed = warnings();
      expect(failed.map((l) => [l.msg, l.alert, l.error, l.attempt])).toEqual([
        ["alert webhook failed", "reserved", "TypeError", 1],
        ["alert webhook failed", "reserved", "TypeError", 2],
        ["alert webhook failed", "reserved", "TypeError", 3],
        ["alert webhook failed", "reserved", "TypeError", 4],
      ]);
      expect(k.posts).toHaveLength(4);
      expect(k.lines.join("\n")).not.toMatch(/SECRET|hook\.example/);
    },
  );

  test("a post that fails, or that the webhook refuses, is tried again until it is taken", async () => {
    const answers = [
      () => Promise.reject(new TypeError("no route")),
      async () => new Response("slow down", { status: 429 }),
      async () => new Response(),
    ];
    const k = setup({ ALERT_WEBHOOK_URL: BOTH }, () =>
      (answers.shift() as () => Promise<Response>)(),
    );
    k.sink.raise("noDayFinal", "0xt:5", "m");
    await Bun.sleep(20);
    expect(k.posts).toHaveLength(3);
    const failed = parsed(k.lines).filter((l) => l.level === "warn");
    expect(failed.map((l) => [l.error, l.attempt])).toEqual([
      ["TypeError", 1],
      ["HTTP 429", 2],
    ]);
  });

  test.each([404, 500])(
    "a webhook that answers %d is logged each time and given up after the last try",
    async (status) => {
      const k = setup({ ALERT_WEBHOOK_URL: BOTH }, async () => new Response("no", { status }));
      k.sink.raise("reserved", null, "m");
      await Bun.sleep(20);
      const failed = parsed(k.lines).filter((l) => l.level === "warn");
      expect(failed.map((l) => [l.msg, l.error, l.attempt])).toEqual(
        [1, 2, 3, 4].map((n) => ["alert webhook failed", `HTTP ${status}`, n]),
      );
      expect(new Set(k.posts.map((p) => JSON.stringify(p.body))).size).toBe(1);
    },
  );

  test("the tries of a failed post are 2, 10 and 30 s apart", async () => {
    jest.useFakeTimers();
    try {
      const at: number[] = [];
      const t0 = Date.now();
      const sink = createAlerts({
        log: () => {},
        webhooks: { critical: BOTH },
        fetch: (async () => {
          at.push((Date.now() - t0) / 1_000);
          return new Response("", { status: 500 });
        }) as never,
      });
      sink.raise("noDayFinal", "0xt:5", "m");
      for (let s = 0; s < 120; s++) {
        for (let i = 0; i < 10; i++) await null;
        jest.advanceTimersByTime(1_000);
      }
      expect(at).toEqual([0, 2, 12, 42]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a webhook that never answers holds up nobody: raise comes back at once, for later alerts too", () => {
    const k = setup({ ALERT_WEBHOOK_URL: BOTH }, () => new Promise<Response>(() => {}));
    expect(k.sink.raise("noDayFinal", "0xt:5", "m")).toBe(true);
    expect(k.sink.raise("reserved", null, "m")).toBe(true);
    expect(k.posts).toHaveLength(2);
  });

  test("resolve ends a raised key and lets it fire again at once; the code's other keys stay", () => {
    const k = setup({});
    k.sink.raise("action", "settle:stuck", "m");
    k.sink.raise("action", "sweep:stuck", "m");
    k.sink.resolve("action", "settle:stuck", { dayId: 5 });
    k.sink.resolve("action", "listDay:stuck");
    const ended = parsed(k.lines).filter((l) => l.msg === "alert resolved");
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ level: "info", alert: "action:settle:stuck", dayId: 5 });
    expect(k.sink.raise("action", "settle:stuck", "m")).toBe(true);
    expect(k.sink.raise("action", "sweep:stuck", "m")).toBe(false);
  });

  test("the sink forgets keys after a month and keeps the latest thousand alerts", () => {
    let now = 0;
    const sink = createAlerts({ log: () => {}, clock: () => now });
    const once = () => sink.raise("dayVoid", "a", "m", {}, { once: true });
    expect([once(), once()]).toEqual([true, false]);
    now += 10 * 86_400;
    sink.raise("reserved", null, "m");
    expect(once()).toBe(false);
    now += 21 * 86_400;
    sink.raise("reserved", null, "m");
    expect(once()).toBe(true);
    for (let i = 0; i < 1_500; i++) sink.raise("dayVoid", String(i), "m");
    expect(sink.sent).toHaveLength(1_000);
    expect(sink.sent.at(-1)?.key).toBe("dayVoid:1499");
  });

  test("a warn that flaps is logged each time and posted once an hour; a critical one is posted each time", async () => {
    let now = 0;
    const posts: string[] = [];
    const lines: string[] = [];
    const sink = createAlerts({
      log: jsonLogger((l) => lines.push(l)),
      webhooks: { warn: WARN, critical: CRITICAL },
      fetch: (async (_u: string, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)).alert);
        return new Response("ok");
      }) as unknown as typeof fetch,
      clock: () => now,
    });
    for (let i = 0; i < 20; i++) {
      for (const code of ["rpcDown", "txPending"] as const) {
        expect(sink.raise(code, null, "m")).toBe(true);
        sink.resolve(code, null);
      }
      now += 20;
    }
    await Bun.sleep(1);
    expect(posts.filter((p) => p === "rpcDown")).toHaveLength(1);
    expect(posts.filter((p) => p === "txPending")).toHaveLength(20);
    expect(parsed(lines).filter((l) => l.alert === "rpcDown" && l.level === "error")).toHaveLength(
      20,
    );
    now += 3_600;
    sink.raise("rpcDown", null, "m");
    await Bun.sleep(1);
    expect(posts.filter((p) => p === "rpcDown")).toHaveLength(2);
  });

  test("an alert that never got through is raised again a minute later, `once` or not", async () => {
    let now = 0;
    let up = false;
    const posts: string[] = [];
    const sink = createAlerts({
      log: () => {},
      webhooks: { critical: CRITICAL, warn: WARN },
      fetch: (async (_u: string, init?: RequestInit) => {
        if (up) posts.push(JSON.parse(String(init?.body)).alert);
        return new Response("", { status: up ? 200 : 503 });
      }) as unknown as typeof fetch,
      clock: () => now,
      postAgainMs: [0],
    });
    const raise = async () => {
      const fired = [
        sink.raise("noDayFinal", "a", "m", {}, { once: true }),
        sink.raise("reserved", null, "m"),
      ];
      await Bun.sleep(5);
      return fired;
    };
    expect(await raise()).toEqual([true, true]);
    up = true;
    now = 59;
    expect(await raise()).toEqual([false, false]);
    now = 60;
    expect(await raise()).toEqual([true, true]);
    expect(posts.sort()).toEqual(["noDayFinal:a", "reserved"]);
    // It got through: once is once, and an hour is an hour.
    now = 200;
    expect(await raise()).toEqual([false, false]);
  });

  test("a code that is not in the table is a type error (this file is type-checked)", () => {
    // @ts-expect-error: not in ALERT_CODES
    const code: AlertCode = "notACode";
    expect(String(code)).toBe("notACode");
  });
});
