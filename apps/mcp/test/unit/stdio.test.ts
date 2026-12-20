import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { MARKET } from "../fixtures.ts";
import { startStubApi } from "../stub-api.ts";
import { env } from "../support.ts";

const KEY = `cls_${"S".repeat(43)}`;
const ENTRY = join(import.meta.dir, "..", "..", "src", "stdio.ts");
const api = startStubApi(18820, [
  { method: "GET", path: "/v1/markets", body: env([MARKET], { nextCursor: null }) },
]);
afterAll(() => api.stop());
/** The minimum a child Bun needs on Windows and elsewhere; nothing else of this process's environment. */
const base = () => {
  const out: Record<string, string> = {};
  for (const k of [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
  ]) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
};

describe("stdio transport (spec D10, D11)", () => {
  test("the spawned entry serves tools; the key is sent and no forwarding header is", async () => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["run", ENTRY],
        env: { ...base(), CLOSARI_API_URL: api.url, CLOSARI_API_KEY: KEY },
        stderr: "pipe",
      }),
    );
    expect((await client.listTools()).tools.length).toBe(17);
    expect(
      (await client.callTool({ name: "closari_list_markets", arguments: {} })).isError,
    ).toBeFalsy();
    const h = api.calls[0]?.headers as Headers;
    expect(h.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(h.has("x-real-ip")).toBe(false);
    expect(h.has("x-closari-country")).toBe(false);
    await client.close();
  }, 30_000);
  test("a malformed key stops start-up with the variable named and the value hidden", async () => {
    const p = Bun.spawn([process.execPath, "run", ENTRY], {
      env: { ...base(), CLOSARI_API_KEY: "cls_bad-secret-value" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await p.exited).toBe(1);
    const err = await new Response(p.stderr).text();
    expect(err).toContain("CLOSARI_API_KEY");
    expect(err).not.toContain("secret-value");
  }, 30_000);
});
