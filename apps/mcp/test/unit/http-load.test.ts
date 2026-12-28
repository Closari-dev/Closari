// What one request may ask for and how many answers may wait, over real HTTP and with the server in a process of its own.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

const PORT = 18812;
const URL_ = `http://127.0.0.1:${PORT}`;
const list = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list" });
const batch = (n: number) => JSON.stringify(Array.from({ length: n }, (_, i) => list(i + 1)));
const HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const post = (body: BodyInit, headers: Record<string, string> = {}) =>
  fetch(`${URL_}/mcp`, { method: "POST", headers: { ...HEADERS, ...headers }, body });

let child: ReturnType<typeof Bun.spawn>;
const rss: number[] = [];
beforeAll(async () => {
  child = Bun.spawn([process.execPath, join(import.meta.dir, "../http-child.ts"), String(PORT)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  let up = () => {};
  const ready = new Promise<void>((done) => {
    up = done;
  });
  void (async () => {
    let text = "";
    const decoder = new TextDecoder();
    for await (const part of child.stdout as ReadableStream<Uint8Array>) {
      text += decoder.decode(part, { stream: true });
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      for (const l of lines) {
        if (l.startsWith("port ")) up();
        if (l.startsWith("rss ")) rss.push(Number(l.slice(4)));
      }
    }
  })();
  await ready;
}, 30_000);
afterAll(() => {
  child.kill();
});

/** Sends one request and reads nothing of its answer. */
function unread(body: string, extra = ""): Promise<Socket> {
  return new Promise((done, fail) => {
    const s = connect(PORT, "127.0.0.1", () => {
      s.pause();
      s.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n${extra}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        () => done(s),
      );
    });
    s.on("error", fail);
  });
}
async function healthMs(): Promise<number> {
  const at = performance.now();
  expect((await fetch(`${URL_}/healthz`)).status).toBe(200);
  return performance.now() - at;
}

describe("messages in one request", () => {
  test("five are answered; more are refused, whatever stands before the text", async () => {
    const ok = await post(batch(5));
    expect(ok.status).toBe(200);
    expect((await ok.text()).match(/"id":/g)?.length).toBe(5);
    const bom = "\ufeff";
    for (const body of [batch(6), batch(100), `${bom}${batch(6)}`, ` \r\n\t${batch(6)}`]) {
      const res = await post(new TextEncoder().encode(body));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32600 }, id: null });
    }
    expect((await post(new TextEncoder().encode(bom + JSON.stringify(list(1))))).status).toBe(200);
    // Notifications and answers count too: each of them is handled.
    const notes = Array.from({ length: 6 }, () => ({ jsonrpc: "2.0", method: "notifications/x" }));
    expect((await post(JSON.stringify(notes))).status).toBe(400);
  });

  test("a body that is no JSON, or empty, gets the protocol's own error", async () => {
    for (const body of ["", "{", "nope"]) {
      const res = await post(body);
      expect([body, res.status]).toEqual([body, 400]);
      expect(await res.json()).toMatchObject({ error: { code: -32700 } });
    }
  });

  test("the size limit holds for a body that does not state its length", async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (sent >= 64 * 1_048_576) return c.close();
        sent += 65_536;
        c.enqueue(new Uint8Array(65_536).fill(32));
        await Bun.sleep(0);
      },
    });
    const res = await fetch(`${URL_}/mcp`, {
      method: "POST",
      headers: HEADERS,
      body: endless,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    // The rest is not taken in: far less than the 64 MB on offer.
    expect(sent).toBeLessThan(16 * 1_048_576);
  });
});

test("forty requests at once whose answers nobody reads: health stays fast, memory steady, and it recovers", async () => {
  for (const n of [100, 5, 1]) {
    await Bun.sleep(600);
    const before = rss.at(-1) as number;
    // Forty visitors, so that only the limit for everybody together holds them back.
    const sockets = await Promise.all(
      Array.from({ length: 40 }, (_, i) => unread(batch(n), `X-Real-IP: 203.0.113.${i + 1}\r\n`)),
    );
    const waits: number[] = [];
    for (let i = 0; i < 15; i++) {
      waits.push(await healthMs());
      await Bun.sleep(100);
    }
    const most = Math.max(...rss.slice(-4));
    console.log(
      `  ${n} messages: health ${Math.round(Math.max(...waits))} ms, ${before} to ${most} MB`,
    );
    expect(Math.max(...waits)).toBeLessThan(1_500);
    expect(most - before).toBeLessThan(60);
    for (const s of sockets) s.destroy();
    await Bun.sleep(300);
    // Every place is free again.
    const after = await Promise.all(Array.from({ length: 8 }, () => post(batch(1))));
    expect(after.map((r) => r.status)).toEqual(Array(8).fill(200));
    await Promise.all(after.map((r) => r.text()));
  }
}, 60_000);
