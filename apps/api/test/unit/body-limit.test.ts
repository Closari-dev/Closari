import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_BODY_BYTES } from "../../src/app.ts";
import { serveApi } from "../../src/serve.ts";
import { StreamHub } from "../../src/stream.ts";
import { testDeps } from "../support.ts";

describe("the largest request the API reads", () => {
  let server: ReturnType<typeof serveApi>;
  beforeAll(() => {
    const deps = testDeps({} as never);
    server = serveApi(deps, new StreamHub(deps), { hostname: "127.0.0.1", port: 0 });
  });
  afterAll(() => server.stop(true));
  const post = (path: string, body: BodyInit) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.example" },
      body,
    });
  /** Valid JSON of so many bytes. */
  const json = (bytes: number) => `{"x":"${"a".repeat(bytes - 8)}"}`;
  const chunked = (bytes: number) =>
    new ReadableStream({
      start(c) {
        const text = new TextEncoder().encode(json(bytes));
        for (let i = 0; i < text.length; i += 10_000) c.enqueue(text.subarray(i, i + 10_000));
        c.close();
      },
    });

  test("64 KB pass, with and without a stated length", async () => {
    expect(MAX_BODY_BYTES).toBe(65_536);
    for (const body of [json(MAX_BODY_BYTES), chunked(MAX_BODY_BYTES)]) {
      const r = await post("/v1/trades/build", body);
      // It was read and parsed: the schema refuses it.
      expect([r.status, (await r.json()).error.code]).toEqual([400, "BAD_REQUEST"]);
    }
  });

  test("a byte more is refused in plain words, on both surfaces, and a browser can read it", async () => {
    for (const path of ["/v1/trades/build", "/trpc/trades.build"])
      for (const body of [json(MAX_BODY_BYTES + 1), chunked(MAX_BODY_BYTES + 1)]) {
        const r = await post(path, body);
        expect([path, r.status]).toEqual([path, 413]);
        expect(await r.json()).toEqual({
          error: {
            code: "BODY_TOO_LARGE",
            message: "The request is too large.",
            details: { maxBytes: 65_536 },
          },
        });
        expect(r.headers.get("access-control-allow-origin")).toBe("*");
      }
  });
});
