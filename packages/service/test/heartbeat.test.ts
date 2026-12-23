import { describe, expect, test } from "bun:test";
import { checkHeartbeat, SelfCheck } from "../src/check.ts";
import { envReader } from "../src/env.ts";
import { createHeartbeat, heartbeatUrl } from "../src/heartbeat.ts";

const URL_ = "https://beat.heartbeat.invalid/ping/T0k3n-of-the-heartbeat";
type Answer = () => Promise<Response> | Response;

function setup(parts = ["checks", "timelock"], answer: Answer = () => new Response("OK")) {
  let ms = 1_000_000;
  const asked: { url: string; init: RequestInit }[] = [];
  const lines: string[] = [];
  const beat = createHeartbeat({
    url: URL_,
    parts,
    log: (level, msg, f) => lines.push(JSON.stringify({ level, msg, ...f })),
    fetch: (async (url: string, init: RequestInit) => {
      asked.push({ url, init });
      return answer();
    }) as never,
    clock: () => ms,
  });
  const settle = () => Bun.sleep(1);
  return {
    beat,
    asked,
    lines,
    settle,
    later: (s: number) => (ms += s * 1_000),
    set: (a: Answer) => (answer = a),
  };
}

describe("the heartbeat to an outside service", () => {
  test("a plain GET once every part has completed a run, at most once a minute", async () => {
    const k = setup();
    k.beat("checks");
    k.beat("checks");
    expect(k.asked).toEqual([]);
    k.beat("timelock");
    expect(k.asked).toHaveLength(1);
    expect(k.asked[0]?.url).toBe(URL_);
    expect(k.asked[0]?.init.method).toBe("GET");
    expect(k.asked[0]?.init.body).toBeUndefined();
    await k.settle();
    for (let s = 0; s < 45; s += 15) {
      k.later(15);
      k.beat("checks");
      k.beat("timelock");
    }
    expect(k.asked).toHaveLength(1);
    k.later(15);
    k.beat("checks");
    expect(k.asked).toHaveLength(2);
    expect(k.lines).toEqual([]);
  });

  test("a part that stands still silences it, whatever the others do", async () => {
    const k = setup();
    k.beat("checks");
    k.beat("timelock");
    await k.settle();
    for (let i = 0; i < 40; i++) {
      k.later(15);
      k.beat("checks");
    }
    expect(k.asked).toHaveLength(1);
    k.beat("timelock");
    expect(k.asked).toHaveLength(2);
  });

  test("a failure disturbs nothing, is logged once without the address, and ends with the next success", async () => {
    const k = setup(["tick"], () => Promise.reject(new TypeError(`no route to ${URL_}`)));
    const answers: Answer[] = [
      () => Promise.reject(new TypeError(`no route to ${URL_}`)),
      () => new Response("gone", { status: 404 }),
      () => {
        throw new Error(URL_);
      },
    ];
    for (const a of answers) {
      k.set(a);
      expect(() => k.beat("tick")).not.toThrow();
      await k.settle();
      k.later(60);
    }
    expect(k.asked).toHaveLength(3);
    expect(k.lines).toHaveLength(1);
    expect(k.lines[0]).toContain('"level":"warn"');
    k.set(() => new Response("OK"));
    k.beat("tick");
    await k.settle();
    expect(k.lines).toHaveLength(2);
    expect(k.lines.join()).not.toMatch(/T0k3n|heartbeat\.invalid|https/);
  });

  test("a service that never answers holds up nothing, is given up after seconds, and is asked once at a time", async () => {
    const k = setup(["tick"], () => new Promise<Response>(() => {}));
    k.beat("tick");
    for (let i = 0; i < 5; i++) {
      k.later(60);
      k.beat("tick");
    }
    expect(k.asked).toHaveLength(1);
    const signal = k.asked[0]?.init.signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    // It follows no redirect: the address is a secret, and another host would learn that it was used.
    expect(k.asked[0]?.init.redirect).toBe("error");
  });

  test("without an address it does nothing", () => {
    const beat = createHeartbeat({ url: undefined, parts: ["tick"], log: () => {} });
    expect(() => beat("tick")).not.toThrow();
  });

  test("--check sends nothing: it must not feign a sign of life", async () => {
    let asked = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(`${++asked}`),
    });
    const lines: string[] = [];
    try {
      const check = new SelfCheck("x", (l) => lines.push(l));
      checkHeartbeat(check, `http://127.0.0.1:${server.port}/T0k3n`);
      checkHeartbeat(check, undefined);
      await Bun.sleep(100);
      expect([asked, check.done()]).toEqual([0, 0]);
      expect(lines.join()).not.toMatch(/T0k3n|127\.0/);
      // The server is really there.
      createHeartbeat({ url: `http://127.0.0.1:${server.port}/`, parts: ["t"], log: () => {} })(
        "t",
      );
      await Bun.sleep(200);
      expect(asked).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("HEARTBEAT_URL: optional, https only, never shown", () => {
    const of = (v?: string) => {
      const r = envReader({ HEARTBEAT_URL: v });
      return [heartbeatUrl(r), r.problems];
    };
    expect(of()).toEqual([undefined, []]);
    expect(of("  ")).toEqual([undefined, []]);
    expect(of(` ${URL_} `)).toEqual([URL_, []]);
    for (const bad of [
      "http://beat.heartbeat.invalid/T0k3n",
      "beat.heartbeat.invalid/T0k3n",
      "https://user:T0k3n@beat.heartbeat.invalid/",
      "ftp://beat.heartbeat.invalid/T0k3n",
    ])
      expect(of(bad)).toEqual([undefined, ["HEARTBEAT_URL must be an https URL without a user"]]);
  });
});
