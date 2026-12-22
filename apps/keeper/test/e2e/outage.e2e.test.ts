import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  exchangeCalendarAbi,
  marketFactoryAbi,
  settlement,
  settlementOracleAbi,
} from "@closari/core";
import { type Contracts, discoverContracts, jsonLogger } from "@closari/service";
import type { Address } from "viem";
import { loadConfig } from "../../src/config.ts";
import { createKeeper, type Keeper } from "../../src/keeper.ts";
import { MockRounds } from "../../src/mock-rounds.ts";
import { acct, type Chain, deployLocal, keyOf, startAnvil, tickerTokens } from "./anvil.ts";

// The keeper against a node that does not mine, and against one that serves no logs (M8 spec §7.6).
const PORT = Number(process.env.KEEPER_TEST_RPC_PORT ?? 18599);
const T0 = 1_795_608_000; // Wed 2026-11-25 12:00 UTC = 07:00 ET
const WED = 20782;
const MON = 20787; // Friday closes early and is not listed

let chain: Chain;
let c: Contracts;
let tokens: Record<string, Address>;
let proxy: ReturnType<typeof Bun.serve>;
/** JSON-RPC methods the proxy in front of anvil refuses. */
const refused = new Set<string>();
const lines: string[] = [];
const log = jsonLogger((l) => lines.push(l), "debug");

const keeperOf = (i: number, env: Record<string, string> = {}): Promise<Keeper> =>
  createKeeper(
    loadConfig({
      RPC_URL: `http://127.0.0.1:${proxy.port}`,
      KEEPER_PRIVATE_KEY: keyOf(i),
      FACTORY_ADDRESS: c.factory,
      MOCK_ROUNDS: "true",
      ...env,
    }),
    { rounds: new MockRounds(), log, syncWaitMs: 500 },
  );
const countOf = (i: number, blockTag: "latest" | "pending") =>
  chain.client.getTransactionCount({ address: acct(i).address, blockTag });
/** Ticks until `done`, six seconds of chain time apart when the chain moves. */
async function until(k: Keeper, done: () => Promise<boolean>, max = 60) {
  for (let i = 0; i < max; i++) {
    await k.tick();
    if (await done()) return;
    await chain.test.increaseTime({ seconds: 6 });
    await chain.test.mine({ blocks: 1 });
  }
  throw new Error(`not done after ${max} ticks\n${lines.slice(-30).join("\n")}`);
}

beforeAll(async () => {
  chain = await startAnvil(PORT, T0);
  await chain.at(T0 + 1);
  c = await discoverContracts(chain.client, await deployLocal(chain.rpc, ["NVDA", "TSLA"]));
  tokens = await tickerTokens(chain.client, c.allowList);
  proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const text = await req.text();
      const body = JSON.parse(text) as
        | { id: number; method: string }[]
        | { id: number; method: string };
      const all = Array.isArray(body) ? body : [body];
      if (all.some((r) => refused.has(r.method))) {
        const replies = all.map(({ id }) => ({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Internal error" },
        }));
        return Response.json(Array.isArray(body) ? replies : replies[0]);
      }
      return fetch(chain.rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: text,
      });
    },
  });
}, 600_000);

afterAll(async () => {
  proxy?.stop(true);
  await chain?.stop();
});

/** Both tokens' closes of a day are final. */
const settled = async (dayId: number) =>
  (
    await Promise.all(
      Object.values(tokens).map(
        (token) =>
          chain.client.readContract({
            address: c.oracle,
            abi: settlementOracleAbi,
            functionName: "closeResult",
            args: [token, dayId],
          }) as Promise<{ final_: boolean }>,
      ),
    )
  ).every((r) => r.final_);
/** Both tokens have the day. */
const listed = async (dayId: number) =>
  (
    await Promise.all(
      Object.values(tokens).map(
        (token) =>
          chain.client.readContract({
            address: c.factory,
            abi: marketFactoryAbi,
            functionName: "dayInfo",
            args: [token, dayId],
          }) as Promise<{ createdTs: bigint }>,
      ),
    )
  ).every((d) => d.createdTs > 0n);
const closeOf = async (dayId: number) =>
  Number(
    (
      (await chain.client.readContract({
        address: c.calendar,
        abi: exchangeCalendarAbi,
        functionName: "session",
        args: [dayId],
      })) as { closeTs: bigint }
    ).closeTs,
  );
const OPENS = settlement.SETTLE_DELAY + 5;

describe("a keeper through an outage of its node", () => {
  test("a node that does not mine: one nonce at a time, replaced with higher fees, then the day settles", async () => {
    const k = await keeperOf(4, { TX_TIMEOUT_SECONDS: "2" });
    // Both tokens have their day.
    await until(k, async () => (await k.tick()).results.length === 0);
    await chain.at((await closeOf(WED)) + OPENS);

    await chain.test.setAutomine(false);
    const used = await countOf(4, "latest");
    const fees: bigint[] = [];
    for (let i = 0; i < 4; i++) {
      await k.tick();
      // Never a second nonce behind the one that is stuck.
      expect((await countOf(4, "pending")) - used).toBe(1);
      const { pending } = await chain.test.getTxpoolContent();
      const mine = Object.entries(pending).find(
        ([a]) => a.toLowerCase() === acct(4).address.toLowerCase(),
      );
      const [tx] = Object.values(mine?.[1] ?? {});
      fees.push(BigInt((tx as { maxFeePerGas?: string } | undefined)?.maxFeePerGas ?? 0));
    }
    expect(fees.at(-1) as bigint).toBeGreaterThan(fees[0] as bigint);
    expect(await countOf(4, "latest")).toBe(used);
    expect(lines.some((l) => l.includes("stuck transaction replaced"))).toBe(true);

    await chain.test.setAutomine(true);
    await chain.test.mine({ blocks: 1 });
    await until(k, () => settled(WED));
    expect(await countOf(4, "pending")).toBe(await countOf(4, "latest"));
  }, 300_000);

  test("a node that serves no logs: the closes of the tokens it knows settle all the same", async () => {
    const k = await keeperOf(5);
    // Saturday: Monday is listed, once Wednesday is swept (until then the factory refuses, and the keeper waits).
    await chain.at(T0 + 3 * 86_400);
    await until(k, () => listed(MON));
    refused.add("eth_getLogs");
    try {
      await chain.at((await closeOf(MON)) + OPENS);
      await until(k, () => settled(MON));
      await until(k, async () => lines.some((l) => l.includes('"alert":"logSyncFailed"')));
    } finally {
      refused.clear();
    }
  }, 300_000);
});
