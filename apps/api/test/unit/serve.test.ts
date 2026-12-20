import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveApi } from "../../src/serve.ts";
import { StreamHub } from "../../src/stream.ts";
import { testDeps } from "../support.ts";

const INFRA = join(import.meta.dir, "..", "..", "..", "..", "infra");

describe("production mode (M11)", () => {
  test("the API server never runs in Bun's development mode", async () => {
    const deps = testDeps({} as never);
    const server = serveApi(deps, new StreamHub(deps), { hostname: "127.0.0.1", port: 0 });
    try {
      expect(server.development).toBe(false);
      const r = await fetch(`http://127.0.0.1:${server.port}/no-such-path`);
      expect(r.headers.get("content-type") ?? "").not.toContain("text/html");
    } finally {
      server.stop(true);
    }
  });

  test("the indexer and API units and containers set NODE_ENV=production", () => {
    for (const unit of ["closari-indexer.service", "closari-api.service"]) {
      const text = readFileSync(join(INFRA, "shared-host", unit), "utf8");
      expect([unit, /^Environment=NODE_ENV=production$/m.test(text)]).toEqual([unit, true]);
    }
    const compose = readFileSync(join(INFRA, "docker-compose.yml"), "utf8");
    expect(compose.match(/^ {6}NODE_ENV: production$/gm)).toHaveLength(2);
  });
});
