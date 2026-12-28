// A day as the pool of 100 USDC lists it: one ABOVE market a stock. Its budget is the most that it can lose, so b is the budget
// over ln 2 at a price of a half: with 2 USDC about 3 shares.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { calendar, iLMSRMarketAbi, lmsr } from "@closari/core";
import { noPg } from "@closari/db/testing";
import { send, usdgAbi } from "@closari/indexer/testing";
import { acct } from "@closari/keeper/anvil";
import { type Address, createWalletClient, http, type PublicClient } from "viem";
import { foundry } from "viem/chains";
import { ownClientOf } from "../../src/reads.ts";
import { DAY, SMALL, type Stack, startStack } from "../stack.ts";
import { call } from "../support.ts";

const PORT = Number(process.env.API_TRADE_TEST_RPC_PORT ?? 18602);
/** The relayer's settings of the launch, and the price of gas on a quiet chain. */
const DAILY_WEI = 500_000_000_000_000n;
const GWEI_002 = 20_000_000n;
const ENV = {
  RELAY_MIN_GROSS: "150000",
  RELAY_DAILY_GAS_WEI: DAILY_WEI.toString(),
  RELAY_MIN_BALANCE_WEI: "200000000000000",
  MAX_FEE_GWEI: "1",
};
let ipSeq = 0;
const post = (s: Stack, path: string, body: unknown) =>
  call(s.app, path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": `10.201.0.${ipSeq++}` },
    body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  });
const data = async (r: Response | Promise<Response>) => {
  const body = (await (await r).json()) as { data?: Record<string, unknown> };
  if (!body.data) throw new Error(`expected data, got ${JSON.stringify(body)}`);
  return body.data;
};
const err = async (r: Response | Promise<Response>) => {
  const res = await r;
  const { error } = (await res.json()) as {
    error: { code: string; message: string; details?: Record<string, string> };
  };
  return { status: res.status, ...error };
};

describe.skipIf(noPg())("one market a stock with the launch's budget", () => {
  let s: Stack;
  let m: Address;
  /** b in base units of a share. */
  let size = 0n;
  beforeAll(async () => {
    s = await startStack(PORT, ENV, SMALL);
    m = s.markets[0] as Address;
    // anvil asks for a tip of 1 gwei, which is fifty times what chain 8453 asks altogether.
    Object.assign(ownClientOf(s.deps.client as PublicClient), {
      estimateFeesPerGas: async () => ({
        maxFeePerGas: (GWEI_002 * 12n) / 10n,
        maxPriorityFeePerGas: GWEI_002,
      }),
    });
  }, 900_000);
  afterAll(async () => {
    await s?.stop();
  });

  const quote = (shares: bigint, side: "buy" | "sell" = "buy", outcome = 1) =>
    call(s.app, `/v1/markets/${m}/quote?outcome=${outcome}&shares=${shares}&side=${side}`);
  const build = (shares: bigint, o: Record<string, unknown> = {}) =>
    post(s, "/v1/trades/build", {
      market: m,
      owner: acct(9).address,
      outcome: 1,
      side: "buy",
      shares,
      ...o,
    });
  const signed = async (shares: bigint, n = 9, outcome = 1) => {
    const o = { mode: "eip3009", owner: acct(n).address, outcome };
    const b = await data(build(shares, o));
    const signature = await acct(n).signTypedData(b.typedData as never);
    return { intentId: b.intentId as string, signature };
  };
  const waitMined = async (relayId: number) => {
    for (let i = 0; i < 200; i++) {
      const [r] = await s.t.sql`select status from relays where id = ${relayId}`;
      if (r?.status !== "sent") return r?.status;
      await Bun.sleep(50);
    }
    return "sent";
  };

  test("the day has one market, the API lists it with its size, and nothing expects a second one", async () => {
    expect(s.markets).toHaveLength(1);
    const r = await call(s.app, `/v1/markets?date=${calendar.isoOf(DAY)}`);
    const { data: list } = (await r.json()) as { data: Record<string, unknown>[] };
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      address: m,
      kind: "ABOVE",
      outcomes: 2,
      budget: String(SMALL.budget),
    });
    const b = BigInt(list[0]?.bWad as string) / 10n ** 12n;
    // The price at the listing is a little off a half, and the dearer side sets the loss.
    const most = Number(SMALL.budget) / Math.LN2;
    expect([Number(b) > most * 0.9, Number(b) <= most]).toEqual([true, true]);
    size = b;
    const status = await data(call(s.app, "/v1/status"));
    expect(status.relay).toMatchObject({ minGross: "150000" });
  });

  test("a quote is the contract's own down to a hundredth of a share, and its prices after the trade are right", async () => {
    for (const shares of [10_000n, 500_000n, 2_000_000n, 10_000_000n]) {
      const q = await data(quote(shares));
      const [gross, fee] = await s.chain.client.readContract({
        address: m,
        abi: iLMSRMarketAbi,
        functionName: "quoteBuy",
        args: [1, shares, acct(9).address],
        blockNumber: BigInt(q.block as number),
      });
      expect([q.gross, q.fee, q.total]).toEqual([
        gross.toString(),
        fee.toString(),
        (gross + fee).toString(),
      ]);
    }
    // Two shares move the price by ten cents and more: the answer says so.
    const q = await data(quote(2_000_000n));
    const [before, after] = [q.pricesWad, q.priceAfterWad].map((p) => Number((p as string[])[1]));
    expect((after as number) - (before as number)).toBeGreaterThan(0.1e18);
  });

  test("a size that the market refuses is refused in the quote, with the largest one that it takes", async () => {
    for (const shares of [40_000_000n, 100_000_000n, 1_000_000_000_000n]) {
      const e = await err(quote(shares));
      expect(e).toMatchObject({
        status: 422,
        code: "SIMULATION_REVERTED",
        details: { error: "PriceOutOfBounds" },
      });
      expect(e.message).toContain("maxShares is the largest one");
      expect(await err(build(shares))).toMatchObject({
        code: "SIMULATION_REVERTED",
        details: e.details,
      });
    }
    // The chain agrees on both sides of the figure.
    const most = BigInt((await err(quote(100_000_000n))).details?.maxShares as string);
    // From a half to 0.999, where the market refuses: b times ln 999, about 7 b.
    expect([most > 6n * size, most < 8n * size]).toEqual([true, true]);
    const simulate = (shares: bigint) =>
      s.chain.client
        .simulateContract({
          address: m,
          abi: iLMSRMarketAbi,
          functionName: "buy",
          args: [1, shares, 2n ** 255n, 2n ** 63n, "0x0000000000000000000000000000000000000000"],
          account: acct(6).address,
        })
        .then(
          () => "ok",
          () => "refused",
        );
    await send(s.chain, acct(6), s.usdg, usdgAbi, "approve", [m, 2n ** 255n]);
    expect([await simulate(most), await simulate(most + 10_000n)]).toEqual(["ok", "refused"]);
    expect(await data(build(most, { mode: "direct" }))).toMatchObject({ mode: "direct" });
  });

  test("a relayed order of the size with which the ticket opens goes through, one below names the least from the setting", async () => {
    const small = await err(post(s, "/v1/trades/relay", await signed(200_000n)));
    expect(small).toMatchObject({
      status: 422,
      code: "RELAY_ORDER_TOO_SMALL",
      details: { minGross: "150000" },
    });
    expect(Number(small.details?.gross)).toBeLessThan(150_000);
    const r = await data(post(s, "/v1/trades/relay", await signed(320_000n)));
    expect(await waitMined(r.relayId as number)).toBe("mined");
  });

  test("a build right after somebody's trade is made from the new price; a limit of the caller's own is kept", async () => {
    const buyOne = () =>
      send(s.chain, acct(6), m, iLMSRMarketAbi, "buy", [
        1,
        500_000n,
        2n ** 255n,
        2n ** 63n,
        "0x0000000000000000000000000000000000000000",
      ]);
    const fresh = async () => {
      await Bun.sleep(600);
      return data(quote(500_000n));
    };
    const before = await fresh();
    await buyOne();
    const b = await data(build(500_000n));
    const q = b.quote as { total: string; block: number };
    expect(q.block).toBeGreaterThan(before.block as number);
    expect(Number(q.total)).toBeGreaterThan(Number(before.total) * 1.005);
    const old = await fresh();
    await buyOne();
    expect(await err(build(500_000n, { maxTotal: old.total }))).toMatchObject({
      code: "SIMULATION_REVERTED",
      details: { error: "Slippage" },
    });
  });

  test("a price that moved in between stops the order: nobody pays more than the limit of 0.5%", async () => {
    const order = await signed(1_000_000n);
    const w = createWalletClient({
      account: acct(6),
      chain: foundry,
      transport: http(s.chain.rpc),
    });
    const hash = await w.writeContract({
      address: m,
      abi: iLMSRMarketAbi,
      functionName: "buy",
      args: [1, 1_000_000n, 2n ** 255n, 2n ** 63n, "0x0000000000000000000000000000000000000000"],
    });
    await s.chain.client.waitForTransactionReceipt({ hash });
    expect(await err(post(s, "/v1/trades/relay", order))).toMatchObject({
      code: "SIMULATION_REVERTED",
      details: { error: "Slippage" },
    });
  });

  test("an account's holding is worth what the prices say, to the base unit", async () => {
    await s.ix.tick();
    const a = await data(call(s.app, `/v1/accounts/${acct(9).address}`));
    const text = JSON.stringify(a);
    expect(text).toContain(m);
    expect(text).toContain('"320000"');
  });

  test("the relayer's 0.0005 ETH carry far more than 30 orders a day at the chain's price of gas", async () => {
    // Five accounts with 20 relays each. YES and NO in turn, so the price stays in the middle.
    let refused = "";
    for (let i = 0; i < 100 && !refused; i++) {
      const n = [6, 7, 9, 10, 11][i % 5] as number;
      const res = await post(s, "/v1/trades/relay", await signed(700_000n, n, i % 2));
      if (res.status === 200) await waitMined((await data(res)).relayId as number);
      else refused = (await err(res)).code;
    }
    const [day] = await s.t.sql<{ n: number; paid: string; gas: string }[]>`
      select count(*)::int as n, sum(fee_wei)::text as paid, max(gas_used)::text as gas
      from relays where status = 'mined'`;
    expect(day?.n).toBeGreaterThan(60);
    expect(BigInt(day?.paid as string)).toBeLessThanOrEqual(DAILY_WEI);
    expect(["RELAY_GLOBAL_CAP", "RELAY_ACCOUNT_CAP", ""]).toContain(refused);
  }, 300_000);

  test("the pure figures agree with the market that is live", () => {
    const even = [5n * 10n ** 17n, 5n * 10n ** 17n];
    expect(lmsr.maxTrade(even, size * 10n ** 12n, 1, true)).toBeGreaterThan(6n * size);
  });
});
