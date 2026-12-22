import { expect, test } from "bun:test";
import { startAnvil } from "./anvil.ts";

const T0 = 1_798_000_000;
/** A port that nobody uses now: other tests may run on the same computer. */
function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = s;
  s.stop(true);
  return port as number;
}

test("startAnvil fails when somebody else answers on its port, instead of testing against that chain", async () => {
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json({ jsonrpc: "2.0", id: 1, result: "0x7a69" }),
  });
  try {
    await expect(startAnvil(other.port as number, T0)).rejects.toThrow("is taken");
  } finally {
    other.stop(true);
  }
});

test("startAnvil fails at once when its anvil ends", async () => {
  const at = performance.now();
  // Not a time that anvil takes.
  await expect(startAnvil(freePort(), -1)).rejects.toThrow("anvil ended with code");
  expect(performance.now() - at).toBeLessThan(8_000);
}, 20_000);

test("a chain that starts is its own, at the time it was given", async () => {
  const chain = await startAnvil(freePort(), T0);
  try {
    expect(Number((await chain.client.getBlock()).timestamp)).toBe(T0);
  } finally {
    await chain.stop();
  }
}, 20_000);
