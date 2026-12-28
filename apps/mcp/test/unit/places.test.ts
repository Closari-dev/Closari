// The places of the hosted server: who gets one, and when it is free again.
import { describe, expect, test } from "bun:test";
import { loadMcpConfig } from "../../src/config.ts";
import { Places, visitorOf } from "../../src/http/places.ts";
import { createHttpApp } from "../../src/http.ts";

const take = (p: Places, who: string) => {
  const leave = p.take(who);
  if (typeof leave === "string") throw new Error(leave);
  return leave;
};
/** An answer in `parts`, whose end never comes when `open`. */
const answer = (parts: string[], open = false, onCancel = () => {}) =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        const next = parts.shift();
        if (next !== undefined) c.enqueue(new TextEncoder().encode(next));
        else if (!open) c.close();
      },
      cancel: onCancel,
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
const readerOf = (r: Response) => (r.body as ReadableStream<Uint8Array>).getReader();

describe("a place", () => {
  test("each visitor has a few, and all together have more", () => {
    const p = new Places(2, 3);
    const a = take(p, "a");
    take(p, "a");
    expect(p.take("a")).toBe("visitor");
    take(p, "b");
    expect(p.take("c")).toBe("all");
    a();
    a(); // given back once, however often it is said
    take(p, "a");
    expect(p.take("c")).toBe("all");
  });

  test("is held until the answer has been read to its end", async () => {
    const p = new Places(1, 1);
    const reader = readerOf(p.until(answer(["one", "two"]), take(p, "a")));
    await reader.read();
    expect(p.take("a")).toBe("visitor");
    await reader.read();
    expect((await reader.read()).done).toBe(true);
    take(p, "a");
  });

  test("is free when the reader leaves, when nobody reads on, and when there is nothing to read", async () => {
    let cancelled = 0;
    const onCancel = () => {
      cancelled += 1;
    };
    const p = new Places(1, 1, 30);
    await p.until(answer(["one"], true, onCancel), take(p, "a")).body?.cancel();
    const reader = readerOf(p.until(answer(["one", "two"], true, onCancel), take(p, "a")));
    await reader.read();
    expect(p.take("a")).toBe("visitor");
    await Bun.sleep(80);
    await expect(reader.read()).rejects.toThrow("not read");
    expect(cancelled).toBe(2);
    p.until(new Response(null, { status: 202 }), take(p, "a"));
    take(p, "a");
  });

  test("waits as long as a tool works: only an answer that is ready and unread runs out", async () => {
    const p = new Places(1, 1, 20);
    const slow = new Response(
      new ReadableStream<Uint8Array>({
        async pull(c) {
          await Bun.sleep(80);
          c.enqueue(new TextEncoder().encode("done"));
          c.close();
        },
      }),
    );
    expect(await p.until(slow, take(p, "a")).text()).toBe("done");
  });
});

test("one visitor is one IPv4 address or one IPv6 /64", () => {
  expect(visitorOf("203.0.113.9")).toBe("203.0.113.9");
  expect(visitorOf("2001:db8:1:2::9")).toBe(visitorOf("2001:db8:1:2:ffff::1"));
  expect(visitorOf("2001:db8:1:2::9")).not.toBe(visitorOf("2001:db8:1:3::9"));
});

test("without a place the answer says so, and a refused request gives its place back", async () => {
  const cfg = loadMcpConfig({ CLOSARI_API_URL: "http://127.0.0.1:9" }, "http");
  const app = createHttpApp(cfg, { log: () => {}, places: new Places(1, 2) });
  const ask = (ip: string, body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}') =>
    app.fetch(
      new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: {
          host: "127.0.0.1",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-real-ip": ip,
        },
        body,
      }),
      { requestIP: () => ({ address: "127.0.0.1" }) },
    );
  const first = await ask("203.0.113.1");
  const again = await ask("203.0.113.1");
  expect([again.status, again.headers.get("retry-after")]).toEqual([429, "2"]);
  await ask("203.0.113.2");
  expect((await ask("203.0.113.3")).status).toBe(503);
  expect(await first.text()).toContain("closari_");
  for (let i = 0; i < 3; i++) {
    const bad = await ask("203.0.113.1", "{");
    expect(bad.status).toBe(400);
    await bad.text();
  }
  const next = await ask("203.0.113.1");
  expect(next.status).toBe(200);
  await next.text();
  await app.close();
});
