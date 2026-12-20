import { describe, expect, test } from "bun:test";
import { refreshPrice1m } from "../src/aggregates.ts";
import type { Sql } from "../src/client.ts";

const fake = (errors: unknown[]) => {
  let calls = 0;
  const sql = {
    unsafe: async () => {
      calls += 1;
      const e = errors.shift();
      if (e) throw e;
    },
  } as unknown as Sql;
  return { sql, calls: () => calls };
};
const concurrent = () =>
  Object.assign(
    new Error("could not refresh continuous aggregate price_1m due to a concurrent refresh"),
    {
      code: "55P03",
    },
  );

describe("refreshPrice1m", () => {
  test("a concurrent refresh is retried and then succeeds", async () => {
    const f = fake([concurrent(), concurrent()]);
    await refreshPrice1m(f.sql, null, { backoffMs: 1 });
    expect(f.calls()).toBe(3);
  });

  test("a refresh that keeps colliding returns quietly after the attempts", async () => {
    const f = fake(Array.from({ length: 10 }, concurrent));
    await refreshPrice1m(f.sql, null, { attempts: 3, backoffMs: 1 });
    expect(f.calls()).toBe(3);
  });

  test("any other error is thrown at once", async () => {
    const f = fake([new Error("boom")]);
    await expect(refreshPrice1m(f.sql, null, { backoffMs: 1 })).rejects.toThrow("boom");
    expect(f.calls()).toBe(1);
  });
});
