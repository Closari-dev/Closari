import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let proc: Bun.Subprocess<"ignore", "pipe", "inherit">;
let dir = "";
let base = "";

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "closari-preview-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html>");
  writeFileSync(join(dir, "security-headers.json"), JSON.stringify({ "X-Frame-Options": "DENY" }));
  proc = Bun.spawn(["node", "apps/site/serve-preview.mjs", "0"], {
    env: { ...process.env, CLOSARI_PREVIEW_ROOT: dir },
    stdout: "pipe",
  });
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!base) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`preview exited before printing its URL: ${seen}`);
    seen += decoder.decode(value);
    base = /http:\/\/127\.0\.0\.1:\d+/.exec(seen)?.[0] ?? "";
  }
});
afterAll(() => {
  proc.kill();
  rmSync(dir, { recursive: true, force: true });
});

test("every response carries the security headers: 200, 404, 403 and 405", async () => {
  const cases: [string, string, number][] = [
    ["GET", "/", 200],
    ["GET", "/missing.js", 404],
    ["GET", "/..%2f..%2fx.txt", 403],
    ["POST", "/", 405],
  ];
  for (const [method, path, status] of cases) {
    const r = await fetch(base + path, { method });
    expect(r.status).toBe(status);
    expect(r.headers.get("x-frame-options")).toBe("DENY");
  }
});
