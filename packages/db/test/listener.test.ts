import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import net from "node:net";
import { openListener } from "../src/index.ts";
import { freshDatabase, noPg, type TestDb } from "../src/testing.ts";

describe.skipIf(noPg())("openListener: a connection of its own that only listens", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await freshDatabase({ migrate: false });
  });
  afterAll(async () => {
    await t?.drop();
  });

  const until = async (pred: () => boolean | Promise<boolean>, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!(await pred()) && Date.now() < end) await Bun.sleep(20);
    return pred();
  };
  /** A listener on `chan`, with what it reported and the server processes it holds. */
  function open(app: string, url = t.url, heard: () => void = () => {}) {
    const got: string[] = [];
    const closed: Error[] = [];
    const l = openListener(
      url,
      "chan",
      {
        onNotify: (p) => {
          got.push(p);
          heard();
        },
        onClose: (e) => void closed.push(e),
      },
      { app },
    );
    const pids = async () =>
      (
        await t.sql<
          { pid: number }[]
        >`select pid from pg_stat_activity where application_name = ${app}`
      ).map((r) => r.pid);
    return { l, got, closed, pids };
  }

  test("once it is ready every notification arrives, in order, over one connection", async () => {
    const a = open("listen-ready");
    await a.l.ready;
    for (const n of ["1", "2", "3"]) await t.sql`select pg_notify('chan', ${n})`;
    expect(await until(() => a.got.length >= 3)).toBe(true);
    expect(a.got).toEqual(["1", "2", "3"]);
    expect(await a.pids()).toHaveLength(1);
    await a.l.end();
  });

  test("the connection is kept however long it is open and idle, also when the URL sets limits for the pool", async () => {
    // The library's timers run on a clock the test moves; the connection itself is real.
    jest.useFakeTimers();
    try {
      const a = open("listen-old", `${t.url}?idle_timeout=60&max_lifetime=600`);
      await a.l.ready;
      jest.advanceTimersByTime(2 * 3_600_000);
      jest.useRealTimers();
      await t.sql`select pg_notify('chan', 'two hours later')`;
      expect(await until(() => a.got.length + a.closed.length > 0)).toBe(true);
      expect([a.got, a.closed]).toEqual([["two hours later"], []]);
      await a.l.end();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a connection the server ends is reported once, with the reason, and nothing reopens it", async () => {
    const a = open("listen-cut");
    await a.l.ready;
    const [pid] = await a.pids();
    await t.sql`select pg_terminate_backend(${pid as number})`;
    expect(await until(() => a.closed.length > 0)).toBe(true);
    await Bun.sleep(500); // no other connection may come: a fixed wait is the only way to see an absence
    expect(await a.pids()).toEqual([]);
    expect(a.closed).toHaveLength(1);
    expect((a.closed[0]?.cause as { code?: string } | undefined)?.code).toBe("57P01");
    await a.l.end();
  });

  test("end() drops the connection and reports nothing more", async () => {
    const a = open("listen-end");
    await a.l.ready;
    await a.l.end();
    expect(await until(async () => (await a.pids()).length === 0)).toBe(true);
    await t.sql`select pg_notify('chan', 'late')`;
    expect([a.got, a.closed]).toEqual([[], []]);
  });

  test("end() while a notification is handled: the others that came with it are not reported", async () => {
    const a = open("listen-inside", t.url, () => void a.l.end());
    await a.l.ready;
    // Sent together, when the transaction commits.
    await t.sql`select pg_notify('chan', n::text) from generate_series(1, 3) n`;
    expect(await until(async () => (await a.pids()).length === 0)).toBe(true);
    expect([a.got, a.closed]).toEqual([["1"], []]);
  });

  test("a server that accepts and never answers: end() does not wait for it, and `ready` rejects", async () => {
    const held = new Set<net.Socket>();
    const server = net.createServer((c) => {
      held.add(c);
      c.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const { port } = server.address() as net.AddressInfo;
      const a = open("listen-silent", `postgres://postgres@127.0.0.1:${port}/none`);
      const failed = a.l.ready.then(
        () => null,
        (e: unknown) => e,
      );
      expect(await until(() => held.size > 0)).toBe(true);
      await a.l.end();
      expect(await failed).toBeInstanceOf(Error);
      expect(a.closed).toEqual([]);
    } finally {
      for (const c of held) c.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
