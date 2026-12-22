import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fetchFrom } from "../../src/api/source.ts";
import { loadMcpConfig } from "../../src/config.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
});
function serve(answer: (req: Request, peer: string) => Response | Promise<Response>) {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (r, srv) => answer(r, srv.requestIP(r)?.address ?? ""),
  });
  servers.push(s);
  return `http://127.0.0.1:${s.port}`;
}

describe("the source address of calls to the API", () => {
  test("a call comes from the configured address, with its method, headers and body", async () => {
    const url = serve(async (req, peer) =>
      Response.json(
        { peer, method: req.method, ip: req.headers.get("x-real-ip"), body: await req.text() },
        { status: 429, headers: { "retry-after": "7" } },
      ),
    );
    const f = fetchFrom("127.0.18.11");
    const res = await f(`${url}/v1/x?a=1`, {
      method: "POST",
      headers: new Headers({ "x-real-ip": "203.0.113.9", "content-type": "application/json" }),
      body: '{"n":1}',
    });
    expect([res.status, res.ok, res.headers.get("retry-after")]).toEqual([429, false, "7"]);
    expect(await res.json()).toEqual({
      peer: "127.0.18.11",
      method: "POST",
      ip: "203.0.113.9",
      body: '{"n":1}',
    });
  });

  test("a redirect is an error, a timeout an AbortError or TimeoutError, a closed port rejects", async () => {
    const f = fetchFrom("127.0.18.11");
    const away = serve(() => new Response(null, { status: 302, headers: { location: "/other" } }));
    await expect(f(away, { redirect: "error" })).rejects.toThrow("redirect");
    const slow = serve(() => new Promise<Response>(() => {}));
    const e = await f(slow, { signal: AbortSignal.timeout(50) }).catch((x: Error) => x.name);
    expect(["AbortError", "TimeoutError"]).toContain(e as string);
    await expect(f("http://127.0.0.1:1/")).rejects.toThrow();
  });

  test("MCP_API_SOURCE_ADDRESS is one IP address; unset, the system chooses", () => {
    const load = (v?: string) => loadMcpConfig({ MCP_API_SOURCE_ADDRESS: v }, "http").apiSource;
    expect(load()).toBeNull();
    expect(load("127.0.18.11")).toBe("127.0.18.11");
    for (const bad of ["127.0.18.11/32", "localhost", "127.0.18.999"])
      expect(() => load(bad)).toThrow("MCP_API_SOURCE_ADDRESS must be an IP address");
  });
});

describe("main-http --check", () => {
  const run = async (env: Record<string, string>) => {
    const p = Bun.spawn(
      [process.execPath, join(import.meta.dir, "../../src/main-http.ts"), "--check"],
      { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { text: out + err, code };
  };

  test("reads the settings, says so and ends without listening", async () => {
    const r = await run({});
    expect(r.code).toBe(0);
    expect(r.text).toContain("mcp check passed");
    expect(r.text).not.toContain("listening");
  }, 20_000);

  test("fails with the name of a wrong setting", async () => {
    const r = await run({ MCP_TRUSTED_PROXY_CIDRS: "loopback" });
    expect(r.code).toBe(1);
    expect(r.text).toContain("MCP_TRUSTED_PROXY_CIDRS");
    expect(r.text).not.toContain("passed");
  }, 20_000);
});
