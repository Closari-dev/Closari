import { describe, expect, test } from "bun:test";
import { HermesAuthError, HermesClient, HermesError, type Hex } from "../src/index.ts";

const ID = `0x${"cd".repeat(32)}` as Hex;

function body(publishTime: number, prev?: number) {
  return {
    binary: { encoding: "hex", data: ["504e4155deadbeef"] },
    parsed: [
      {
        id: "cd".repeat(32),
        price: { price: "18812000000", conf: "9000000", expo: -8, publish_time: publishTime },
        ema_price: { price: "18812000000", conf: "9000000", expo: -8, publish_time: publishTime },
        metadata: prev === undefined ? { slot: 1 } : { slot: 1, prev_publish_time: prev },
      },
    ],
  };
}

function fakeFetch(status: number, json?: unknown) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    return new Response(json === undefined ? "" : JSON.stringify(json), { status });
  }) as typeof fetch;
  return { f, seen };
}

describe("HermesClient", () => {
  test("fetchUpdateAt parses the update and the publish times", async () => {
    const { f, seen } = fakeFetch(200, body(1000, 999));
    const c = new HermesClient({ url: "https://hermes.example", fetch: f });
    const u = await c.fetchUpdateAt(ID, 1000);
    expect(u).toEqual({
      updateData: ["0x504e4155deadbeef"],
      price: 18_812_000_000n,
      conf: 9_000_000n,
      expo: -8,
      publishTime: 1000,
      prevPublishTime: 999,
    });
    const url = new URL(seen[0]?.url ?? "");
    expect(url.pathname).toBe("/v2/updates/price/1000");
    expect(url.searchParams.getAll("ids[]")).toEqual([ID]);
    expect(url.searchParams.get("encoding")).toBe("hex");
    expect(url.searchParams.get("parsed")).toBe("true");
  });

  test("latestUpdate uses the latest path; a missing prev_publish_time becomes -1", async () => {
    const { f, seen } = fakeFetch(200, body(1234));
    const u = await new HermesClient({ url: "https://hermes.example/", fetch: f }).latestUpdate(ID);
    expect(new URL(seen[0]?.url ?? "").pathname).toBe("/v2/updates/price/latest");
    expect(u?.prevPublishTime).toBe(-1);
  });

  test("the API key goes in the configured header", async () => {
    const a = fakeFetch(200, body(1, 0));
    await new HermesClient({ url: "https://h.example", apiKey: "k1", fetch: a.f }).fetchUpdateAt(
      ID,
      1,
    );
    expect(a.seen[0]?.headers.authorization).toBe("Bearer k1");
    const b = fakeFetch(200, body(1, 0));
    await new HermesClient({
      url: "https://h.example",
      apiKey: "k2",
      apiKeyHeader: "x-api-key",
      fetch: b.f,
    }).fetchUpdateAt(ID, 1);
    expect(b.seen[0]?.headers["x-api-key"]).toBe("k2");
  });

  test("404 and an unknown feed mean no data yet", async () => {
    expect(
      await new HermesClient({ url: "https://h.example", fetch: fakeFetch(404).f }).fetchUpdateAt(
        ID,
        1,
      ),
    ).toBeNull();
    const other = { ...body(1, 0), parsed: [{ ...body(1, 0).parsed[0], id: "ee".repeat(32) }] };
    expect(
      await new HermesClient({
        url: "https://h.example",
        fetch: fakeFetch(200, other).f,
      }).fetchUpdateAt(ID, 1),
    ).toBeNull();
  });

  test("401 and 403 raise the key error; other failures raise HermesError", async () => {
    for (const s of [401, 403]) {
      const c = new HermesClient({ url: "https://h.example", fetch: fakeFetch(s).f });
      await expect(c.fetchUpdateAt(ID, 1)).rejects.toBeInstanceOf(HermesAuthError);
    }
    const c = new HermesClient({ url: "https://h.example", fetch: fakeFetch(500).f });
    const err = await c.fetchUpdateAt(ID, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HermesError);
    expect(err).not.toBeInstanceOf(HermesAuthError);
    expect((err as HermesError).status).toBe(500);
  });
});
