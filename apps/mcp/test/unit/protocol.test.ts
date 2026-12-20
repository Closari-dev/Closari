import { describe, expect, test } from "bun:test";
import {
  checkAccess,
  createApiKey,
  getPool,
  getStats,
  getStatus,
} from "../../src/tools/protocol.ts";
import { GEO_OPEN, STATUS } from "../fixtures.ts";
import { connect, env, structured, textOf } from "../support.ts";

const tools = [getPool, getStatus, getStats, checkAccess, createApiKey];
const KEY = `cls_${"Q".repeat(43)}`;

describe("protocol tools", () => {
  test("pool, status and stats pass through", async () => {
    const s = await connect(
      [
        { method: "GET", path: "/v1/pool", body: env({ freeCash: "1" }) },
        { method: "GET", path: "/v1/status", body: env({ indexer: { cursor: 120 } }) },
        { method: "GET", path: "/v1/stats", body: env({ phase: "pre-launch" }) },
      ],
      { tools },
    );
    for (const name of ["closari_get_pool", "closari_get_status", "closari_get_stats"])
      expect((await s.client.callTool({ name, arguments: {} })).isError).toBeFalsy();
    await s.close();
  });
  test("closari_get_status adds the relay state to its summary", async () => {
    const run = async (body: unknown) => {
      const s = await connect([{ method: "GET", path: "/v1/status", body: env(body) }], { tools });
      const r = await s.client.callTool({ name: "closari_get_status", arguments: {} });
      await s.close();
      return textOf(r);
    };
    expect(await run(STATUS)).toStartWith(
      "Closari status. Relay enabled; max gas per trade 900000.",
    );
    expect(
      await run({ relay: { enabled: false, paused: true, caps: { gasWei: null } } }),
    ).toStartWith("Closari status. Relay disabled, paused; max gas per trade not set.");
    expect(await run({ indexer: {} })).toStartWith("Closari status.\n");
  });
  test("closari_check_access says plainly whether new positions are refused", async () => {
    const s = await connect([{ method: "GET", path: "/v1/geo", body: env(GEO_OPEN) }], { tools });
    expect(
      textOf(await s.client.callTool({ name: "closari_check_access", arguments: {} })).startsWith(
        "New positions are open for this caller (geofence mode header).",
      ),
    ).toBe(true);
    await s.close();
    const b = await connect(
      [
        {
          method: "GET",
          path: "/v1/geo",
          body: env({ ...GEO_OPEN, country: "US", blocked: true, reason: "country" }),
        },
      ],
      { tools },
    );
    const t = textOf(await b.client.callTool({ name: "closari_check_access", arguments: {} }));
    expect(
      t.startsWith(
        "New positions are refused for this caller's jurisdiction (geofence mode header). Reading, selling, claiming and LP withdrawals stay open.",
      ),
    ).toBe(true);
    await b.close();
  });
  test("closari_create_api_key shows the key once with how to set it; the key is never logged", async () => {
    const s = await connect(
      [
        {
          method: "POST",
          path: "/v1/keys",
          body: env({ key: KEY, prefix: "cls_QQQQ", note: "Shown once." }),
        },
      ],
      { tools },
    );
    const r = await s.client.callTool({ name: "closari_create_api_key", arguments: {} });
    expect(structured<{ data: { key: string } }>(r).data.key).toBe(KEY);
    expect(structured<{ nextSteps: string[] }>(r).nextSteps[0]).toContain("CLOSARI_API_KEY");
    expect(s.logs.join("\n")).not.toContain(KEY);
    await s.close();
  });
});
