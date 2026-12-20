import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { iLMSRMarketAbi } from "@closari/core";
import { setState } from "@closari/db";
import { noPg } from "@closari/db/testing";
import { send, usdgAbi } from "@closari/indexer/testing";
import { acct, PERMIT2 } from "@closari/keeper/anvil";
import type { Address, Hex } from "viem";
import { createApp } from "../../src/app.ts";
import { loadApiConfig } from "../../src/config.ts";
import { type ApiDeps, openApi } from "../../src/deps.ts";
import { FALLBACK_GAS } from "../../src/trade/build.ts";
import type { RelayService } from "../../src/trade/relay.ts";
import { deriveDomain, type UsdgService } from "../../src/trade/usdg.ts";
import { type Stack, startStack } from "../stack.ts";
import { call } from "../support.ts";

const PORT = Number(process.env.API_TRADE_TEST_RPC_PORT ?? 18602);
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const post = (s: Stack, path: string, body: unknown, app = s.app) =>
  call(app, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  });
const data = async (r: Response | Promise<Response>) => {
  const body = (await (await r).json()) as { data?: Record<string, unknown>; error?: unknown };
  if (!body.data) throw new Error(`expected data, got ${JSON.stringify(body)}`);
  return body.data;
};
const err = async (r: Response | Promise<Response>) =>
  ((await (await r).json()) as { error: { code: string; details?: Record<string, unknown> } })
    .error;
const close = async (deps: ApiDeps) => {
  deps.stop();
  await deps.sql.end({ timeout: 5 });
};

describe.skipIf(noPg())("quotes, build and relay on anvil", () => {
  let s: Stack;
  let m0: Address;
  beforeAll(async () => {
    s = await startStack(PORT);
    m0 = s.markets[0] as Address;
  }, 900_000);
  afterAll(async () => {
    await s?.stop();
  });

  async function signedBuy(
    owner: ReturnType<typeof acct>,
    mode: "eip3009" | "permit2" = "eip3009",
    shares = 1_000_000n,
  ) {
    const b = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: owner.address,
        outcome: 1,
        side: "buy",
        shares,
        mode,
      }),
    );
    // The typed data is JSON (uints as decimal strings); viem's encoder takes BigInt(value), so it signs as is.
    const signature = await owner.signTypedData(b.typedData as never);
    return { build: b, signature };
  }
  const waitMined = async (relayId: number) => {
    for (let i = 0; i < 200; i++) {
      const [r] = await s.t.sql`select status from relays where id = ${relayId}`;
      if (r?.status !== "sent") return r?.status;
      await Bun.sleep(50);
    }
    return "sent";
  };

  test("quote equality: random outcomes, sizes, sides and accounts, with and without a discount", async () => {
    await send(s.chain, acct(6), s.usdg, usdgAbi, "approve", [m0, 2n ** 255n]);
    await send(s.chain, acct(6), m0, iLMSRMarketAbi, "buy", [
      0,
      50_000_000n,
      2n ** 255n,
      2n ** 63n,
      ZERO,
    ]);
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    const accounts: (Address | undefined)[] = [
      undefined,
      acct(6).address,
      acct(10).address,
      acct(11).address,
    ];
    for (let k = 0; k < 16; k++) {
      const outcome = rnd(2);
      const side = outcome === 0 && rnd(2) === 0 ? "sell" : "buy";
      const shares = BigInt(1 + rnd(40)) * 1_000_000n;
      const account = accounts[rnd(4)];
      const q = await data(
        call(
          s.app,
          `/v1/markets/${m0}/quote?outcome=${outcome}&shares=${shares}&side=${side}${account ? `&account=${account}` : ""}`,
        ),
      );
      const [gross, fee] = (await s.chain.client.readContract({
        address: m0,
        abi: iLMSRMarketAbi,
        functionName: side === "buy" ? "quoteBuy" : "quoteSell",
        args: [outcome, shares, account ?? ZERO],
        blockNumber: BigInt(q.block as number),
      })) as readonly [bigint, bigint];
      expect([q.gross, q.fee]).toEqual([gross.toString(), fee.toString()]);
      const prices = (await s.chain.client.readContract({
        address: m0,
        abi: iLMSRMarketAbi,
        functionName: "prices",
        blockNumber: BigInt(q.block as number),
      })) as readonly bigint[];
      expect(q.pricesWad).toEqual(prices.map(String));
    }
    const discounted = await data(
      call(
        s.app,
        `/v1/markets/${m0}/quote?outcome=1&shares=5000000&side=buy&account=${acct(11).address}`,
      ),
    );
    expect(discounted.discountBps).toBe(2_000);
  });

  test("a buy sent next, outside the ramp, costs exactly total; price after is within 1e-12", async () => {
    const q = await data(
      call(
        s.app,
        `/v1/markets/${m0}/quote?outcome=1&shares=7000000&side=buy&account=${acct(7).address}`,
      ),
    );
    expect(q.rampActive).toBe(false);
    await send(s.chain, acct(7), s.usdg, usdgAbi, "approve", [m0, 2n ** 255n]);
    const balance = () =>
      s.chain.client.readContract({
        address: s.usdg,
        abi: usdgAbi,
        functionName: "balanceOf",
        args: [acct(7).address],
      }) as Promise<bigint>;
    const before = await balance();
    await send(s.chain, acct(7), m0, iLMSRMarketAbi, "buy", [
      1,
      7_000_000n,
      BigInt(q.total as string),
      2n ** 63n,
      ZERO,
    ]);
    expect((before - (await balance())).toString()).toBe(q.total as string);
    const prices = (await s.chain.client.readContract({
      address: m0,
      abi: iLMSRMarketAbi,
      functionName: "prices",
    })) as readonly bigint[];
    (q.priceAfterWad as string[]).forEach((p, i) => {
      const d = BigInt(p) - (prices[i] as bigint);
      expect((d < 0n ? -d : d) <= 1_000_000n).toBe(true);
    });
  });

  test("EIP-3009 build signed by a test key and relayed: the position goes to the owner", async () => {
    const owner = acct(9);
    const { build, signature } = await signedBuy(owner);
    expect(build.mode).toBe("eip3009");
    const r = await data(post(s, "/v1/trades/relay", { intentId: build.intentId, signature }));
    expect(await waitMined(r.relayId as number)).toBe("mined");
    const shares = (await s.chain.client.readContract({
      address: m0,
      abi: iLMSRMarketAbi,
      functionName: "shares",
      args: [owner.address, 1],
    })) as bigint;
    expect(shares).toBe(1_000_000n);
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: build.intentId, signature })),
    ).toMatchObject({ code: "RELAY_DUPLICATE" });
  });

  test("a bad signature, an expired intent, an unknown market and a sell", async () => {
    const { build, signature } = await signedBuy(acct(9));
    const other = await acct(7).signTypedData(build.typedData as never);
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: build.intentId, signature: other })),
    ).toMatchObject({ code: "SIGNATURE_INVALID" });
    const intent = build.intent as Record<string, unknown>;
    expect(
      await err(
        post(s, "/v1/trades/relay", {
          intent: { ...intent, deadline: "1" },
          mode: "eip3009",
          signature,
        }),
      ),
    ).toMatchObject({ code: "INTENT_EXPIRED" });
    expect(
      await err(
        post(s, "/v1/trades/relay", {
          intent: { ...intent, market: s.usdg },
          mode: "eip3009",
          signature,
        }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(
      await err(
        post(s, "/v1/trades/relay", {
          intent: { ...intent, shares: "1".repeat(79) },
          mode: "eip3009",
          signature,
        }),
      ),
    ).toMatchObject({ code: "BAD_REQUEST" });
    const sell = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: acct(9).address,
        outcome: 1,
        side: "sell",
        shares: 500_000n,
        mode: "eip3009",
      }),
    );
    expect([sell.mode, sell.typedData]).toEqual(["direct", null]);
    // A sell's intent is stored as direct: the relay refuses it (D39).
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: sell.intentId, signature })),
    ).toMatchObject({ code: "BAD_REQUEST" });
  });

  test("gas limit is at least the estimate × 1.2; an unfunded owner gets the fallback and fundsChecked false", async () => {
    const b = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: acct(6).address,
        outcome: 0,
        side: "buy",
        shares: 2_000_000n,
        mode: "direct",
      }),
    );
    const intent = b.intent as { maxTotal: string; deadline: string };
    const est = await s.chain.client.estimateContractGas({
      address: m0,
      abi: iLMSRMarketAbi,
      functionName: "buy",
      args: [0, 2_000_000n, BigInt(intent.maxTotal), BigInt(intent.deadline), ZERO],
      account: acct(6).address,
    });
    expect(BigInt((b.direct as { gas: string }).gas) >= (est * 12n) / 10n).toBe(true);
    expect([b.gasSource, b.fundsChecked]).toEqual(["estimate", true]);
    const poor = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: acct(12).address,
        outcome: 0,
        side: "buy",
        shares: 2_000_000n,
        mode: "direct",
      }),
    );
    expect([poor.gasSource, poor.fundsChecked, (poor.direct as { gas: string }).gas]).toEqual([
      "fallback",
      false,
      ((FALLBACK_GAS.buy * 12_500n) / 10_000n).toString(),
    ]);
    expect((poor.approve as { spender: string }).spender).toBe(m0);
  });

  test("per-account cap: 20 relays a UTC day, the 21st refused; then the global caps", async () => {
    const owner = acct(10);
    for (let i = 0; i < 20; i++) {
      const { build, signature } = await signedBuy(owner);
      const r = await data(post(s, "/v1/trades/relay", { intentId: build.intentId, signature }));
      expect(await waitMined(r.relayId as number)).toBe("mined");
    }
    const { build, signature } = await signedBuy(owner);
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: build.intentId, signature })),
    ).toMatchObject({ code: "RELAY_ACCOUNT_CAP" });
    for (const extra of [{ RELAY_DAILY_MAX: "1" }, { RELAY_DAILY_GAS_WEI: "1" }]) {
      const deps = await openApi(loadApiConfig({ ...s.env, ...extra }), { log: () => {} });
      const x = await signedBuy(acct(11));
      expect(
        await err(
          post(
            s,
            "/v1/trades/relay",
            { intentId: x.build.intentId, signature: x.signature },
            createApp(deps),
          ),
        ),
      ).toMatchObject({ code: "RELAY_GLOBAL_CAP" });
      await close(deps);
    }
  }, 300_000);

  test("pause flag, automatic pause after 5 reverts, low balance, and no key", async () => {
    await setState(s.t.sql, "relay.paused", true);
    const x = await signedBuy(acct(11));
    expect(
      await err(
        post(s, "/v1/trades/relay", { intentId: x.build.intentId, signature: x.signature }),
      ),
    ).toMatchObject({ code: "RELAY_DISABLED" });
    await setState(s.t.sql, "relay.paused", false);
    const relay = s.deps.services.relay as RelayService;
    const [row] = await s.t.sql`select id from relays order by id desc limit 1`;
    for (let i = 0; i < 5; i++) await relay.recordOutcome(Number(row?.id), "reverted", 21_000n, 1n);
    expect(
      (await s.t.sql`select value from service_state where key = 'relay.paused'`)[0]?.value,
    ).toBe(true);
    expect(
      (
        await s.t.sql`select count(*)::int as n from alerts where key = 'relayAutoPaused:reverts'`
      )[0]?.n,
    ).toBe(1);
    await relay.recordOutcome(Number(row?.id), "mined", 21_000n, 1n);
    await setState(s.t.sql, "relay.paused", false);
    const low = await openApi(
      loadApiConfig({ ...s.env, RELAY_MIN_BALANCE_WEI: (10n ** 30n).toString() }),
      { log: () => {} },
    );
    const y = await signedBuy(acct(11));
    expect(
      await err(
        post(
          s,
          "/v1/trades/relay",
          { intentId: y.build.intentId, signature: y.signature },
          createApp(low),
        ),
      ),
    ).toMatchObject({ code: "RELAY_DISABLED" });
    expect(
      (
        await s.t
          .sql`select count(*)::int as n from alerts where key = 'relayAutoPaused:lowBalance'`
      )[0]?.n,
    ).toBe(1);
    await setState(s.t.sql, "relay.paused", false);
    await close(low);
    const { RELAYER_PRIVATE_KEY: _k, ...noKey } = s.env;
    const none = await openApi(loadApiConfig(noKey), { log: () => {} });
    expect(none.services.relay).toBeUndefined();
    expect(
      await err(
        post(
          s,
          "/v1/trades/relay",
          { intentId: y.build.intentId, signature: y.signature },
          createApp(none),
        ),
      ),
    ).toMatchObject({ code: "RELAY_DISABLED" });
    await close(none);
    const off = await openApi(loadApiConfig({ ...s.env, RELAY_ENABLED: "false" }), {
      log: () => {},
    });
    expect(
      await err(
        post(
          s,
          "/v1/trades/relay",
          { intentId: y.build.intentId, signature: y.signature },
          createApp(off),
        ),
      ),
    ).toMatchObject({ code: "RELAY_DISABLED" });
    await close(off);
  });

  test("pool build: deposit with its EIP-3009 typed data, and the withdrawal calls", async () => {
    const from = acct(6).address;
    const d = await data(post(s, "/v1/pool/build", { kind: "deposit", from, assets: 5_000_000n }));
    expect((d.call as { to: string }).to).toBe(s.c.pool);
    expect((d.approve as { spender: string }).spender).toBe(s.c.pool);
    const auth = d.authorization as { typedData: { message: { to: string; value: string } } };
    expect([auth.typedData.message.to, auth.typedData.message.value]).toEqual([
      s.c.pool,
      "5000000",
    ]);
    for (const body of [
      { kind: "withdrawInstant", owner: from, shares: 1_000n },
      { kind: "requestWithdraw", owner: from, shares: 1_000n },
      { kind: "claimWithdrawal", receiver: from },
    ]) {
      const w = await data(post(s, "/v1/pool/build", body));
      expect((w.call as { to: string; data: string }).data.startsWith("0x")).toBe(true);
    }
  });

  test("the USDG domain match and its override (D35)", async () => {
    const d = await deriveDomain(s.chain.client, s.usdg, 31337, {}, () => {});
    expect([d?.name, d?.version]).toEqual(["Mock USDG", "1"]);
    const o = await deriveDomain(
      s.chain.client,
      s.usdg,
      31337,
      { name: "Other", version: "9" },
      () => {},
    );
    expect([o?.name, o?.version]).toEqual(["Other", "9"]);
  });

  test("after setFacetRemoved(true) the probe switches to Permit2: old builds get USDG_MODE_CHANGED, Permit2 builds relay", async () => {
    const usdg = s.deps.services.usdg as UsdgService;
    const old = await signedBuy(acct(9));
    await send(s.chain, acct(0), s.usdg, usdgAbi, "setFacetRemoved", [true]);
    await usdg.refresh();
    expect(usdg.mode).toBe("permit2");
    expect(
      await err(
        post(s, "/v1/trades/relay", { intentId: old.build.intentId, signature: old.signature }),
      ),
    ).toMatchObject({ code: "USDG_MODE_CHANGED" });
    const owner = acct(7);
    const p = await signedBuy(owner, "permit2", 2_000_000n);
    expect(p.build.mode).toBe("permit2");
    expect(p.build.witnessTypeString).toContain("ClosariTrade witness)");
    // Solady's ERC20 (MockUSDG) gives Permit2 an infinite allowance: no approval, and the build asks for none.
    const allowance = await s.chain.client.readContract({
      address: s.usdg,
      abi: usdgAbi,
      functionName: "allowance",
      args: [owner.address, PERMIT2],
    });
    expect(allowance).toBe(2n ** 256n - 1n);
    expect(p.build.approve).toBeNull();
    const sharesOf = () =>
      s.chain.client.readContract({
        address: m0,
        abi: iLMSRMarketAbi,
        functionName: "shares",
        args: [owner.address, 1],
      }) as Promise<bigint>;
    const before = await sharesOf();
    const r = await data(
      post(s, "/v1/trades/relay", { intentId: p.build.intentId, signature: p.signature as Hex }),
    );
    expect(await waitMined(r.relayId as number)).toBe("mined");
    expect((await sharesOf()) - before).toBe(2_000_000n);
    const [alert] = await s.t.sql`select code from alerts where key = 'usdgModeChanged'`;
    expect(alert?.code).toBe("usdgModeChanged");
    await send(s.chain, acct(0), s.usdg, usdgAbi, "setFacetRemoved", [false]);
    await usdg.refresh();
    expect(usdg.mode).toBe("eip3009");
  });

  test("a final market's quote is MARKET_NOT_TRADING", async () => {
    await s.ix.tick();
    const [old] = await s.t
      .sql`select '0x' || encode(address, 'hex') as a from markets where state <> 0 limit 1`;
    expect(old).toBeDefined();
    expect(
      await err(call(s.app, `/v1/markets/${old?.a}/quote?outcome=0&shares=1000000&side=buy`)),
    ).toMatchObject({ code: "MARKET_NOT_TRADING" });
  });
});
