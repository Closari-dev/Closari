import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { housePoolAbi, iLMSRMarketAbi, lMSRMarketAbi } from "@closari/core";
import { setApiState } from "@closari/db";
import { noPg } from "@closari/db/testing";
import { send, usdgAbi } from "@closari/indexer/testing";
import { acct, PERMIT2 } from "@closari/keeper/anvil";
import {
  type Address,
  BaseError,
  createWalletClient,
  decodeFunctionData,
  type Hex,
  http,
  parseAbi,
  parseSignature,
  RpcRequestError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createApp } from "../../src/app.ts";
import { loadApiConfig, RELAY_MAX_GAS_DEFAULT } from "../../src/config.ts";
import { type ApiDeps, openApi } from "../../src/deps.ts";
import type { KeyService } from "../../src/keys.ts";
import { buildTrade, FALLBACK_GAS } from "../../src/trade/build.ts";
import {
  eip3009TypedData,
  type IntentJson,
  intentFromJson,
  intentHash,
  permit2TypedData,
  RECEIVE_WITH_AUTHORIZATION,
} from "../../src/trade/intent.ts";
import { LINE_MAX, RelayService } from "../../src/trade/relay.ts";
import { resumeRelay } from "../../src/trade/relay-state.ts";
import { deriveDomain, type UsdgService } from "../../src/trade/usdg.ts";
import { type Stack, startStack } from "../stack.ts";
import { call } from "../support.ts";

const permit2Abi = parseAbi(["function invalidateUnorderedNonces(uint256 wordPos, uint256 mask)"]);
const receiveAbi = parseAbi([
  "function receiveWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);
const PORT = Number(process.env.API_TRADE_TEST_RPC_PORT ?? 18602);
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
let ipSeq = 0;
/** Each request from its own client IP (the peer is the trusted proxy), so the per-IP buckets never interfere. */
const nextIp = () => `10.200.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;
const post = (s: Stack, path: string, body: unknown, app = s.app, ip = nextIp()) =>
  call(app, path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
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
    shares = 10_000_000n,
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
    expect(shares).toBe(10_000_000n);
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: build.intentId, signature })),
    ).toMatchObject({ code: "RELAY_DUPLICATE" });
  });

  test("a buy signed before the halt and relayed after it says that trading has ended, not that its deadline passed", async () => {
    const { build, signature } = await signedBuy(acct(9));
    const mkt = Buffer.from(m0.slice(2), "hex");
    const at = (await s.deps.chain.head()).timestamp;
    const [m] = await s.t.sql<
      { halt_ts: string }[]
    >`select halt_ts from markets where address = ${mkt}`;
    await s.t
      .sql`update markets set halt_ts = to_timestamp(${String(at)}::double precision) where address = ${mkt}`;
    try {
      const signed = { intentId: build.intentId, signature };
      const stale = { ...(build.intent as Record<string, unknown>), deadline: "1" };
      for (const body of [signed, { intent: stale, mode: "eip3009", signature }])
        expect(await err(post(s, "/v1/trades/relay", body))).toMatchObject({
          code: "MARKET_HALTED",
          details: { haltTs: at },
        });
    } finally {
      await s.t.sql`update markets set halt_ts = ${m?.halt_ts as string} where address = ${mkt}`;
    }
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
    // The market's accumulators are written only when time has moved since its last trade, which changes the
    // estimate by an SSTORE: move the clock so both estimates below take the same path.
    await s.chain.test.increaseTime({ seconds: 5 });
    await s.chain.test.mine({ blocks: 1 });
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
      ((FALLBACK_GAS.buy * 12_500n) / 10_000n + 80_000n).toString(),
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

  /** Relay rows outside any cap day, in status `sent`, for the counter and sweep tests. */
  const fakeSent = async (
    n: number,
    extra: { tx?: Hex; ageSeconds?: number; owner?: Address; day?: string } = {},
  ) => {
    const ids: number[] = [];
    for (let i = 0; i < n; i++) {
      const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
      const tx = extra.tx ? Buffer.from(extra.tx.slice(2), "hex") : null;
      const [r] = await s.t.sql`
        insert into relays (intent_id, account, market, mode, utc_day, status, tx, created_at)
        values (${id}, ${Buffer.from((extra.owner ?? acct(3).address).slice(2), "hex")}, ${Buffer.from(m0.slice(2), "hex")},
                'eip3009', ${extra.day ?? "2000-01-01"}, 'sent', ${tx}, now() - make_interval(secs => ${extra.ageSeconds ?? 0}))
        returning id`;
      ids.push(Number(r?.id));
    }
    return ids;
  };
  const paused = async () =>
    (await s.t.sql`select value from api_state where key = 'relay.paused'`)[0]?.value;
  /** The newest relays that reverted without a mined one after them, since the last reset. */
  let mark = 0;
  const reverts = async () => {
    const rows = await s.t.sql`
      select status from relays where id > ${mark} and status in ('mined', 'reverted') order by id desc`;
    const end = rows.findIndex((r) => r.status === "mined");
    return end < 0 ? rows.length : end;
  };
  const resetReverts = async () => {
    mark = Number((await s.t.sql`select coalesce(max(id), 0)::int as n from relays`)[0]?.n);
  };
  const openAlert = async (key: string) =>
    (
      await s.t
        .sql`select count(*)::int as n from api_alerts where key = ${key} and resolved_at is null`
    )[0]?.n;
  /** Sends without a simulation or an estimate, so a reverting call is mined; returns the hash. */
  const sendUnchecked = async (
    a: ReturnType<typeof acct>,
    to: Address,
    abi: unknown,
    fn: string,
    args: unknown[],
  ) => {
    const w = createWalletClient({ account: a, chain: foundry, transport: http(s.chain.rpc) });
    const hash = await w.writeContract({
      address: to,
      abi,
      functionName: fn,
      args,
      gas: 500_000n,
    } as never);
    await s.chain.client.waitForTransactionReceipt({ hash });
    return hash;
  };

  test("pause flag and resume, low balance, no key, and the switch in the environment", async () => {
    await setApiState(s.t.sql, "relay.paused", true);
    const x = await signedBuy(acct(11));
    expect(
      await err(
        post(s, "/v1/trades/relay", { intentId: x.build.intentId, signature: x.signature }),
      ),
    ).toMatchObject({ code: "RELAY_DISABLED" });
    await resumeRelay(s.t.sql);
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
    expect(await openAlert("relayAutoPaused:lowBalance")).toBe(1);
    await resumeRelay(s.t.sql);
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

  // Five reverted relays in a row paused relaying for everybody, and one person can make them.
  test("reverts in a row end relaying for their account for the day, also after a restart, and for nobody else", async () => {
    const relay = s.deps.services.relay as RelayService;
    const today = new Date().toISOString().slice(0, 10);
    const one = acct(11);
    const relayed = async (owner: ReturnType<typeof acct>, app = s.app) => {
      const x = await signedBuy(owner);
      return post(
        s,
        "/v1/trades/relay",
        { intentId: x.build.intentId, signature: x.signature },
        app,
      );
    };
    const rows = await fakeSent(5, { owner: one.address, day: today });
    for (const id of rows.slice(0, 4)) await relay.recordOutcome(id, "reverted", 21_000n, 1n);
    // Of another day, or superseded: they do not count.
    const [old] = await fakeSent(1, { owner: one.address });
    await relay.recordOutcome(old as number, "reverted", 21_000n, 1n);
    const [other] = await fakeSent(1, { owner: one.address, day: today });
    await relay.recordOutcome(other as number, "superseded", 21_000n, 1n);
    const mined = await data(relayed(one));
    expect(await waitMined(mined.relayId as number)).toBe("mined");
    // A mined relay ends the row: five more are needed.
    const more = await fakeSent(5, { owner: one.address, day: today });
    for (const id of more) {
      // A row's outcome is recorded once.
      expect(await relay.recordOutcome(id, "reverted", 21_000n, 1n)).toBe(true);
      expect(await relay.recordOutcome(id, "reverted", 21_000n, 1n)).toBe(false);
    }
    const refused = { code: "RELAY_ACCOUNT_CAP", details: { revertsInARow: 5 } };
    expect(await err(relayed(one))).toMatchObject(refused);
    const again = await openApi(loadApiConfig(s.env), { log: () => {} });
    expect(await err(relayed(one, createApp(again)))).toMatchObject(refused);
    await close(again);
    expect([(await paused()) === true, await openAlert("relayReverts")]).toEqual([false, 0]);
    const free = await data(relayed(acct(9)));
    expect(await waitMined(free.relayId as number)).toBe("mined");
    await s.t
      .sql`update relays set status = 'dropped' where status = 'reverted' or id = ${rows[4] as number}`;
  });

  test("reverts in a row over several accounts are an alert, and relaying goes on; a mined relay ends it", async () => {
    const relay = s.deps.services.relay as RelayService;
    const ids: number[] = [];
    // Two accounts are not enough, however many reverts they make.
    for (const n of [3, 3, 4, 3, 4]) ids.push(...(await fakeSent(1, { owner: acct(n).address })));
    for (const id of ids) await relay.recordOutcome(id, "reverted", 21_000n, 1n);
    expect(await openAlert("relayReverts")).toBe(0);
    const [third] = await fakeSent(1, { owner: acct(5).address });
    await relay.recordOutcome(third as number, "reverted", 21_000n, 1n);
    expect([await openAlert("relayReverts"), (await paused()) === true]).toEqual([1, false]);
    const [ok] = await fakeSent(1);
    await relay.recordOutcome(ok as number, "mined", 21_000n, 1n);
    expect(await openAlert("relayReverts")).toBe(0);
  });

  test("the sweep resolves stale sent rows: mined, reverted (counted), and unknown to the chain (dropped)", async () => {
    const relay = s.deps.services.relay as RelayService;
    const okHash = await sendUnchecked(acct(6), s.usdg, usdgAbi, "approve", [m0, 2n ** 255n]);
    // maxTotal 0: the market's slippage check reverts.
    const badHash = await sendUnchecked(acct(6), m0, iLMSRMarketAbi, "buy", [
      0,
      1_000_000n,
      0n,
      2n ** 63n,
      ZERO,
    ]);
    const [okRow] = await fakeSent(1, { tx: okHash });
    const [badRow] = await fakeSent(1, { tx: badHash });
    const [lostRow] = await fakeSent(1, { tx: `0x${"ab".repeat(32)}`, ageSeconds: 3_600 });
    const [freshRow] = await fakeSent(1, { tx: `0x${"cd".repeat(32)}` });
    // A node that asks for a token has not said that there is no such transaction: nothing is dropped on its word.
    const real = s.deps.client as NonNullable<ApiDeps["client"]>;
    const token = async () => {
      throw new RpcRequestError({
        body: {},
        url: "https://rpc.example",
        error: { code: -32602, message: "Archive requests require a personal token." },
      });
    };
    Object.assign(s.deps, {
      client: { ...real, getTransactionReceipt: token, getTransaction: token },
    });
    expect(await relay.sweep()).toBe(0);
    Object.assign(s.deps, { client: real });
    expect(await relay.sweep()).toBe(3);
    const status = async (id: number | undefined) =>
      (
        await s.t
          .sql`select status, fee_wei::text as fee, error_code from relays where id = ${id as number}`
      )[0];
    const ok = await s.chain.client.getTransactionReceipt({ hash: okHash });
    expect(await status(okRow)).toMatchObject({
      status: "mined",
      fee: (ok.gasUsed * ok.effectiveGasPrice).toString(),
    });
    expect((await status(badRow))?.status).toBe("reverted");
    expect(await status(lostRow)).toMatchObject({ status: "dropped", error_code: "NOT_MINED" });
    expect((await status(freshRow))?.status).toBe("sent");
    // Swept in id order: the mined row resets the counter, the reverted one counts.
    expect(await reverts()).toBe(1);
    await resetReverts();
    await s.t.sql`update relays set status = 'dropped' where id = ${freshRow as number}`;
  });

  const blockNow = async () => (await s.chain.client.getBlock()).number;
  /** A `sent` relay row created at chain time `createdAt` (anvil's clock is behind the database's). */
  const relayRow = async (
    intentId: string,
    owner: Address,
    mode: "eip3009" | "permit2",
    createdAt?: number,
  ) => {
    const at = createdAt ?? Number((await s.chain.client.getBlock()).timestamp) - 1;
    const [r] = await s.t.sql`
      insert into relays (intent_id, account, market, mode, utc_day, status, created_at)
      values (${Buffer.from(intentId.slice(2), "hex")}, ${Buffer.from(owner.slice(2), "hex")},
              ${Buffer.from(m0.slice(2), "hex")}, ${mode}, '2000-01-01', 'sent', to_timestamp(${at}))
      returning id`;
    return Number(r?.id);
  };
  const reverted = async (blockNumber: bigint) => ({
    status: "reverted" as const,
    gasUsed: 60_000n,
    effectiveGasPrice: 1n,
    blockNumber,
  });

  test("a reverted relay whose intent was traded in another transaction is superseded and not counted", async () => {
    await resetReverts();
    const relay = s.deps.services.relay as RelayService;
    const { build, signature } = await signedBuy(acct(9));
    const t = intentFromJson(build.intent as IntentJson);
    const sig = parseSignature(signature);
    const start = Number((await s.chain.client.getBlock()).timestamp);
    // Someone else sends the same signed buy directly.
    const done = await send(s.chain, acct(0), m0, lMSRMarketAbi, "buyWithAuthorization", [
      t,
      0n,
      t.deadline,
      Number(sig.v),
      sig.r,
      sig.s,
    ]);
    const id = await relayRow(build.intentId as string, t.owner, "eip3009", start);
    expect(await relay.settleReceipt(id, await reverted(await blockNow()))).toBe("superseded");
    expect(await reverts()).toBe(0);
    const [row] = await s.t.sql`select error_code from relays where id = ${id}`;
    expect(row?.error_code).toBe(`SUPERSEDED_BY:${done.transactionHash}`);
    const [other] = await fakeSent(1);
    expect(await relay.settleReceipt(other as number, await reverted(await blockNow()))).toBe(
      "reverted",
    );
    expect(await reverts()).toBe(1);
    await resetReverts();
  });

  test("a nonce spent without a trade is a counted revert: Permit2 invalidateUnorderedNonces, and an EIP-3009 authorisation to another payee", async () => {
    await resetReverts();
    const relay = s.deps.services.relay as RelayService;
    // Permit2: the owner invalidates the intent's nonce, so the relayed buy reverts.
    const p = await signedBuy(acct(7), "permit2");
    const nonce = BigInt(p.build.intentId as string);
    await send(s.chain, acct(7), PERMIT2, permit2Abi, "invalidateUnorderedNonces", [
      nonce >> 8n,
      1n << (nonce & 255n),
    ]);
    const pid = await relayRow(p.build.intentId as string, acct(7).address, "permit2");
    expect(await relay.settleReceipt(pid, await reverted(await blockNow()))).toBe("reverted");
    expect(await reverts()).toBe(1);
    // EIP-3009: the owner spends the intent's nonce on an authorisation paid to themself (what
    // cancelAuthorization does on FiatToken-style USDC; MockUSDG has no cancelAuthorization).
    const owner = acct(9);
    const e = await signedBuy(owner);
    const td = e.build.typedData as { domain: Record<string, unknown> };
    const validBefore = 2n ** 62n;
    const self = parseSignature(
      await owner.signTypedData({
        domain: td.domain,
        types: { ReceiveWithAuthorization: RECEIVE_WITH_AUTHORIZATION },
        primaryType: "ReceiveWithAuthorization",
        message: {
          from: owner.address,
          to: owner.address,
          value: 1n,
          validAfter: 0n,
          validBefore,
          nonce: e.build.intentId as Hex,
        },
      } as never),
    );
    await send(s.chain, owner, s.usdg, receiveAbi, "receiveWithAuthorization", [
      owner.address,
      owner.address,
      1n,
      0n,
      validBefore,
      e.build.intentId,
      Number(self.v),
      self.r,
      self.s,
    ]);
    const eid = await relayRow(e.build.intentId as string, owner.address, "eip3009");
    expect(await relay.settleReceipt(eid, await reverted(await blockNow()))).toBe("reverted");
    expect(await reverts()).toBe(2);
    await resetReverts();
  });

  /** Spends an EIP-3009 nonce without a trade: an authorisation the owner pays to themself. */
  const spendNonce = async (owner: ReturnType<typeof acct>, nonce: Hex) => {
    const domain = (s.deps.services.usdg as UsdgService).domain;
    const validBefore = 2n ** 62n;
    const sig = parseSignature(
      await owner.signTypedData({
        domain,
        types: { ReceiveWithAuthorization: RECEIVE_WITH_AUTHORIZATION },
        primaryType: "ReceiveWithAuthorization",
        message: {
          from: owner.address,
          to: owner.address,
          value: 1n,
          validAfter: 0n,
          validBefore,
          nonce,
        },
      } as never),
    );
    await send(s.chain, owner, s.usdg, receiveAbi, "receiveWithAuthorization", [
      owner.address,
      owner.address,
      1n,
      0n,
      validBefore,
      nonce,
      Number(sig.v),
      sig.r,
      sig.s,
    ]);
  };
  /** An eip3009 build with fixed fields and the given salt (siblings differ only in salt). */
  const fixedBuild = async (owner: ReturnType<typeof acct>, salt: string, deadline: number) => {
    const b = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: owner.address,
        outcome: 1,
        side: "buy",
        shares: 1_000_000n,
        maxTotal: 2_000_000n,
        deadline,
        salt,
        mode: "eip3009",
      }),
    );
    const signature = await owner.signTypedData(b.typedData as never);
    return { build: b, signature, t: intentFromJson(b.intent as IntentJson) };
  };

  test("superseded is bound to this intent: a sibling intent (another salt) and a direct buy of the same size stay reverted", async () => {
    await resetReverts();
    const relay = s.deps.services.relay as RelayService;
    const owner = acct(9);
    const start = Number((await s.chain.client.getBlock()).timestamp);
    const deadline = start + 600;
    const a = await fixedBuild(owner, `0x${"a1".repeat(32)}`, deadline);
    const sib = await fixedBuild(owner, `0x${"a2".repeat(32)}`, deadline);
    // Intent A is executed by a third party; the sibling's nonce is spent without a trade.
    const sa = parseSignature(a.signature);
    await send(s.chain, acct(0), m0, lMSRMarketAbi, "buyWithAuthorization", [
      a.t,
      0n,
      a.t.deadline,
      Number(sa.v),
      sa.r,
      sa.s,
    ]);
    await spendNonce(owner, sib.build.intentId as Hex);
    const sid = await relayRow(sib.build.intentId as string, owner.address, "eip3009", start);
    expect(await relay.settleReceipt(sid, await reverted(await blockNow()))).toBe("reverted");
    // A direct buy of the same outcome and size, with the intent's nonce spent.
    const c = await fixedBuild(owner, `0x${"a3".repeat(32)}`, deadline);
    await spendNonce(owner, c.build.intentId as Hex);
    await send(s.chain, owner, s.usdg, usdgAbi, "approve", [m0, 2n ** 255n]);
    await send(s.chain, owner, m0, iLMSRMarketAbi, "buy", [
      1,
      1_000_000n,
      2_000_000n,
      2n ** 63n,
      ZERO,
    ]);
    const cid = await relayRow(c.build.intentId as string, owner.address, "eip3009", start);
    expect(await relay.settleReceipt(cid, await reverted(await blockNow()))).toBe("reverted");
    expect(await reverts()).toBe(2);
    // A's own row is superseded by A's execution; a second row cannot claim the same transaction.
    const aid = await relayRow(a.build.intentId as string, owner.address, "eip3009", start);
    expect(await relay.settleReceipt(aid, await reverted(await blockNow()))).toBe("superseded");
    // An execution mined before the relay row was written does not count.
    const late = await fixedBuild(owner, `0x${"a4".repeat(32)}`, deadline);
    const sl = parseSignature(late.signature);
    await send(s.chain, acct(0), m0, lMSRMarketAbi, "buyWithAuthorization", [
      late.t,
      0n,
      late.t.deadline,
      Number(sl.v),
      sl.r,
      sl.s,
    ]);
    const now = Number((await s.chain.client.getBlock()).timestamp);
    const lid = await relayRow(
      late.build.intentId as string,
      owner.address,
      "eip3009",
      now + 3_600,
    );
    expect(await relay.settleReceipt(lid, await reverted(await blockNow()))).toBe("reverted");
    await resetReverts();
  });

  test("the superseded claim is atomic: two concurrent settlements of one row record it once", async () => {
    const relay = s.deps.services.relay as RelayService;
    const owner = acct(9);
    const start = Number((await s.chain.client.getBlock()).timestamp);
    const x = await fixedBuild(owner, `0x${"b1".repeat(32)}`, start + 600);
    const sx = parseSignature(x.signature);
    const done = await send(s.chain, acct(0), m0, lMSRMarketAbi, "buyWithAuthorization", [
      x.t,
      0n,
      x.t.deadline,
      Number(sx.v),
      sx.r,
      sx.s,
    ]);
    const id = await relayRow(x.build.intentId as string, owner.address, "eip3009", start);
    const r = await reverted(await blockNow());
    const outcomes = await Promise.all([relay.settleReceipt(id, r), relay.settleReceipt(id, r)]);
    expect(outcomes.filter((o) => o === "superseded")).toHaveLength(1);
    expect(outcomes.filter((o) => o === null)).toHaveLength(1);
    const claims = await s.t
      .sql`select id from relays where error_code = ${`SUPERSEDED_BY:${done.transactionHash}`}`;
    expect(claims).toHaveLength(1);
  });

  test("a raw intent is stored only after every check: a bad signature or an unknown market leaves no row, and a squat cannot block the owner", async () => {
    const owner = acct(9);
    const domain = (s.deps.services.usdg as UsdgService).domain;
    const head = Number((await s.chain.client.getBlock()).timestamp);
    const raw = {
      market: m0,
      owner: owner.address,
      outcome: 1,
      shares: "3000000",
      maxTotal: "4000000",
      deadline: String(head + 300),
      builder: ZERO,
      salt: `0x${"c1".repeat(32)}`,
    };
    const idOf = (j: typeof raw) => intentHash(intentFromJson(j as IntentJson));
    const stored = async (id: Hex) =>
      (
        await s.t
          .sql`select 1 from trade_intents where intent_id = ${Buffer.from(id.slice(2), "hex")}`
      ).length;
    // A signature by someone else, in the other mode: refused and not stored (no squat).
    const squatSig = await acct(7).signTypedData(
      permit2TypedData(31337, s.usdg, intentFromJson(raw as IntentJson)) as never,
    );
    expect(
      await err(post(s, "/v1/trades/relay", { intent: raw, mode: "permit2", signature: squatSig })),
    ).toMatchObject({ code: "USDG_MODE_CHANGED" });
    const badSig = await acct(7).signTypedData(
      eip3009TypedData(domain as never, intentFromJson(raw as IntentJson)) as never,
    );
    expect(
      await err(post(s, "/v1/trades/relay", { intent: raw, mode: "eip3009", signature: badSig })),
    ).toMatchObject({ code: "SIGNATURE_INVALID" });
    expect(await stored(idOf(raw))).toBe(0);
    const elsewhere = { ...raw, market: s.usdg };
    expect(
      await err(
        post(s, "/v1/trades/relay", { intent: elsewhere, mode: "eip3009", signature: badSig }),
      ),
    ).toMatchObject({ code: "NOT_FOUND" });
    expect(await stored(idOf(elsewhere))).toBe(0);
    // The owner's own build of the same fields is not blocked.
    const built = await data(
      post(s, "/v1/trades/build", {
        ...raw,
        side: "buy",
        shares: 3_000_000n,
        maxTotal: 4_000_000n,
        deadline: head + 300,
        mode: "eip3009",
      }),
    );
    expect(built.intentId).toBe(idOf(raw));
    // A valid raw relay is stored, kept until its deadline.
    const own = { ...raw, salt: `0x${"c2".repeat(32)}`, owner: acct(6).address };
    const ownSig = await acct(6).signTypedData(
      eip3009TypedData(domain as never, intentFromJson(own as IntentJson)) as never,
    );
    const r = await data(
      post(s, "/v1/trades/relay", { intent: own, mode: "eip3009", signature: ownSig }),
    );
    expect(await waitMined(r.relayId as number)).toBe("mined");
    const [row] = await s.t
      .sql`select extract(epoch from expires_at)::bigint::text as e from trade_intents where intent_id = ${Buffer.from(idOf(own).slice(2), "hex")}`;
    expect(row?.e).toBe(own.deadline);
    // Deadlines above 2^40 are refused, so a stored deadline is always an exact number.
    expect(
      await err(
        post(s, "/v1/trades/relay", {
          intent: { ...raw, deadline: (2n ** 40n + 1n).toString() },
          mode: "eip3009",
          signature: badSig,
        }),
      ),
    ).toMatchObject({ code: "BAD_REQUEST" });
  });

  test("without the switch for local tests, no trade signed by a public account is relayed; others are", async () => {
    // A higher cap: the tests above used up account 10's day.
    const env = {
      ...s.env,
      RELAY_PUBLIC_TEST_ACCOUNTS: "false",
      RELAY_PER_ACCOUNT_DAY: "100",
      RELAY_DAILY_MAX: "1000",
    };
    const deps = await openApi(loadApiConfig(env), { log: () => {} });
    try {
      const app = createApp(deps);
      const x = await signedBuy(acct(9));
      for (const body of [
        { intentId: x.build.intentId, signature: x.signature },
        { intent: x.build.intent, mode: "eip3009", signature: x.signature },
      ])
        expect(await err(post(s, "/v1/trades/relay", body, app))).toMatchObject({
          code: "BAD_REQUEST",
          details: { field: "owner" },
        });
      const rows = await s.t.sql`select 1 from relays
        where intent_id = ${Buffer.from((x.build.intentId as string).slice(2), "hex")}`;
      expect(rows).toHaveLength(0);
      // Account 10 is not one of the ten.
      const y = await signedBuy(acct(10));
      const relay = { intentId: y.build.intentId, signature: y.signature };
      const sent = await data(post(s, "/v1/trades/relay", relay, app));
      expect(await waitMined(sent.relayId as number)).toBe("mined");
    } finally {
      await close(deps);
    }
  });

  test("one connection has its relays a day, over all accounts; another connection goes on", async () => {
    const deps = await openApi(loadApiConfig({ ...s.env, RELAY_PER_CONNECTION_DAY: "2" }), {
      log: () => {},
    });
    const app = createApp(deps);
    const from = async (ip: string, n: number) => {
      const x = await signedBuy(acct(n));
      const order = { intentId: x.build.intentId, signature: x.signature };
      return { x, r: await post(s, "/v1/trades/relay", order, app, ip) };
    };
    const minedFrom = async (ip: string, n: number) => {
      const { r } = await from(ip, n);
      expect(await waitMined((await data(r)).relayId as number)).toBe("mined");
    };
    try {
      await s.t.sql`update relays set utc_day = utc_day - 1 where status <> 'sent'`;
      await minedFrom("2001:db8:1:1::1", 9);
      // The same home: an IPv6 client counts by its /64.
      await minedFrom("2001:db8:1:1::2", 10);
      const { x, r } = await from("2001:db8:1:1::3", 11);
      expect([r.status, Number(r.headers.get("retry-after")) > 0]).toEqual([429, true]);
      expect(await err(r)).toMatchObject({
        code: "RELAY_CONNECTION_CAP",
        details: { perDay: 2 },
        message: expect.stringContaining("Send the transaction directly"),
      });
      expect(
        await s.t
          .sql`select id from relays where intent_id = ${Buffer.from((x.build.intentId as string).slice(2), "hex")}`,
      ).toHaveLength(0);
      await minedFrom("2001:db8:1:2::1", 11);
      // The next day it has them again.
      deps.now = () => Math.floor(Date.now() / 1_000) + 86_400;
      await minedFrom("2001:db8:1:1::3", 9);
    } finally {
      await close(deps);
    }
  });

  test("a buy that costs less than the least order is not relayed, whatever its limit says", async () => {
    const small = await signedBuy(acct(9), "eip3009", 100_000n);
    const order = { intentId: small.build.intentId, signature: small.signature };
    const e = await err(post(s, "/v1/trades/relay", order));
    expect(e).toMatchObject({ code: "RELAY_ORDER_TOO_SMALL", details: { minGross: "1000000" } });
    const gross = Number(e.details?.gross);
    expect([gross > 50_000, gross < 100_000]).toEqual([true, true]); // a tenth of a share
    // A high maxTotal is no order size: it only limits.
    const b = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: acct(9).address,
        outcome: 1,
        side: "buy",
        shares: 100_000n,
        maxTotal: 50_000_000n,
        mode: "eip3009",
      }),
    );
    const signature = await acct(9).signTypedData(b.typedData as never);
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: b.intentId, signature })),
    ).toMatchObject({ code: "RELAY_ORDER_TOO_SMALL" });
    // The owner can still send it: only the relayer refuses.
    expect((small.build.direct as { data: string }).data).toStartWith("0x");
    const status = await data(call(s.app, "/v1/status"));
    expect(status.relay).toMatchObject({ caps: { perConnection: 100 }, minGross: "1000000" });
  });

  test("an order that its owner cannot pay does not get in line, and the line has an end", async () => {
    const poor = privateKeyToAccount(`0x${"b7".repeat(32)}`);
    const b = await data(
      post(s, "/v1/trades/build", {
        market: m0,
        owner: poor.address,
        outcome: 1,
        side: "buy",
        shares: 5_000_000n,
        mode: "eip3009",
      }),
    );
    const signature = await poor.signTypedData(b.typedData as never);
    expect(
      await err(post(s, "/v1/trades/relay", { intentId: b.intentId, signature })),
    ).toMatchObject({ code: "SIMULATION_REVERTED", details: { error: "InsufficientBalance" } });
    const relay = s.deps.services.relay as unknown as {
      exclusive<T>(f: () => Promise<T>): Promise<T>;
    };
    let open = () => {};
    const door = new Promise<void>((r) => {
      open = r;
    });
    const line = Array.from({ length: LINE_MAX }, () => relay.exclusive(() => door));
    await expect(relay.exclusive(async () => 1)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    open();
    await Promise.all(line);
    expect(await relay.exclusive(async () => 1)).toBe(1);
  });

  test("a multiplier that changed since the listing: no quote and no trade until it is what it was", async () => {
    const m = s.markets[0] as Address;
    const market = await data(call(s.app, `/v1/markets/${m}`));
    // The address of the markets is Closari's view; the stock token behind it has its own, and the answer says both.
    expect(market).toMatchObject({ ticker: "NVDA", tokenIsView: true });
    expect(market.stockToken).not.toBe(market.token);
    const abi = parseAbi([
      "function updateMultiplier(uint256 m)",
      "function uiMultiplier() view returns (uint256)",
    ]);
    const token = market.token as Address;
    const was = await s.chain.client.readContract({
      address: token,
      abi,
      functionName: "uiMultiplier",
    });
    const ask = () => call(s.app, `/v1/markets/${m}/quote?outcome=1&shares=1000000&side=buy`);
    await data(ask());
    await send(s.chain, acct(0), market.stockToken as Address, abi, "updateMultiplier", [
      (was * 10_007n) / 10_000n,
    ]);
    await Bun.sleep(600);
    try {
      expect(await err(ask())).toMatchObject({ code: "CORPORATE_ACTION_STOP" });
    } finally {
      await send(s.chain, acct(0), market.stockToken as Address, abi, "updateMultiplier", [was]);
      await Bun.sleep(600);
    }
    await data(ask());
  });

  test("an owner with code is refused; an estimate above RELAY_MAX_GAS is refused; a fee cap below the base fee is refused", async () => {
    const owner = acct(8);
    const x = await signedBuy(owner);
    // An EIP-7702 delegation designator: the account now runs code.
    await s.chain.test.setCode({ address: owner.address, bytecode: `0xef0100${"11".repeat(20)}` });
    expect(
      await err(
        post(s, "/v1/trades/relay", { intentId: x.build.intentId, signature: x.signature }),
      ),
    ).toMatchObject({ code: "RELAY_OWNER_CONTRACT" });
    // Built for such an account, the trade is a plain purchase from the start; a signed one is refused with the way out.
    const order = {
      market: x.build.intent ? (x.build.intent as { market: string }).market : "",
      owner: owner.address,
      outcome: 1,
      side: "buy",
      shares: "3000000",
    };
    const plain = await data(post(s, "/v1/trades/build", order));
    expect([plain.mode, plain.typedData]).toEqual(["direct", null]);
    expect((plain.direct as { data: string }).data).toStartWith("0x");
    const signed = await err(post(s, "/v1/trades/build", { ...order, mode: "eip3009" }));
    expect(signed.code).toBe("RELAY_OWNER_CONTRACT");
    await s.chain.test.setCode({ address: owner.address, bytecode: "0x" });
    const tight = await openApi(loadApiConfig({ ...s.env, RELAY_MAX_GAS: "60000" }), {
      log: () => {},
    });
    const y = await signedBuy(acct(11));
    const e = await err(
      post(
        s,
        "/v1/trades/relay",
        { intentId: y.build.intentId, signature: y.signature },
        createApp(tight),
      ),
    );
    expect(e).toMatchObject({ code: "RELAY_GAS_LIMIT", details: { ceiling: "60000" } });
    expect(BigInt(e.details?.estimate as string) > 60_000n).toBe(true);
    await close(tight);
    // A ceiling above the estimate but below estimate × (1 + margin) is refused too: the margin is never cut.
    const est = BigInt(e.details?.estimate as string);
    const near = await openApi(
      loadApiConfig({ ...s.env, RELAY_MAX_GAS: (est + 1_000n).toString() }),
      { log: () => {} },
    );
    const n = await err(
      post(
        s,
        "/v1/trades/relay",
        { intentId: y.build.intentId, signature: y.signature },
        createApp(near),
      ),
    );
    expect(n).toMatchObject({ code: "RELAY_GAS_LIMIT" });
    expect(
      BigInt(n.details?.gasLimit as string) >= ((est - 5_000n) * 12_500n) / 10_000n + 80_000n,
    ).toBe(true);
    await close(near);
    expect(
      await s.t
        .sql`select id from relays where intent_id = ${Buffer.from((y.build.intentId as string).slice(2), "hex")}`,
    ).toHaveLength(0);
    await s.chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: 50_000_000_000n });
    await s.chain.test.mine({ blocks: 1 });
    const capped = await openApi(loadApiConfig({ ...s.env, MAX_FEE_GWEI: "10" }), {
      log: () => {},
    });
    expect(
      await err(
        post(
          s,
          "/v1/trades/relay",
          { intentId: y.build.intentId, signature: y.signature },
          createApp(capped),
        ),
      ),
    ).toMatchObject({ code: "RELAY_FEE_CAP" });
    expect(await openAlert("relayFeeCap")).toBe(1);
    await close(capped);
    await s.chain.test.setNextBlockBaseFeePerGas({ baseFeePerGas: 1_000_000_000n });
    await s.chain.test.mine({ blocks: 1 });
  });

  test("every request to the node has its turn, whatever is asked for, and a relay goes on in the crowd", async () => {
    // A node in front of the chain that notes when each request comes.
    const at: number[] = [];
    const front = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      async fetch(req) {
        const body = await req.text();
        const calls = JSON.parse(body) as unknown;
        const now = performance.now();
        for (let i = 0; i < (Array.isArray(calls) ? calls.length : 1); i++) at.push(now);
        const r = await fetch(s.chain.rpc, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        return new Response(await r.text(), { headers: { "content-type": "application/json" } });
      },
    });
    const PER_SECOND = 20;
    const deps = await openApi(
      loadApiConfig({
        ...s.env,
        RPC_URL: `http://127.0.0.1:${front.port}`,
        RPC_MAX_PER_SECOND: String(PER_SECOND),
      }),
      { log: () => {} },
    );
    try {
      const app = createApp(deps);
      const x = await signedBuy(acct(11));
      const keys = deps.services.keys as KeyService;
      const issuedAt = deps.now();
      await Bun.sleep(1_000);
      at.length = 0;
      const crowd = Array.from({ length: 60 }, async (_, i) => {
        const from = `0x${(0xbeef00 + i).toString(16).padStart(40, "0")}` as Address;
        await post(s, "/v1/pool/build", { kind: "deposit", from, assets: "20000000" }, app);
        const { key } = await keys.create(`10.9.0.${i}`);
        await keys
          .link(key, { account: from, issuedAt, signature: `0x${"1b".repeat(65)}` })
          .catch(() => {});
      });
      const start = performance.now();
      const r = await data(
        post(s, "/v1/trades/relay", { intentId: x.build.intentId, signature: x.signature }, app),
      );
      expect(performance.now() - start).toBeLessThan(8_000);
      expect(await waitMined(r.relayId as number)).toBe("mined");
      await Promise.all(crowd);
      const most = Math.max(...at.map((t) => at.filter((u) => u >= t && u < t + 1_000).length));
      expect(most).toBeLessThanOrEqual(PER_SECOND + 2);
    } finally {
      await close(deps);
      await front.stop(true);
    }
  }, 120_000);

  test("GET /v1/intents: unknown, built, dropped (a nonce the node never saw), then resent over the dropped row and mined", async () => {
    const unknown = `0x${"77".repeat(32)}`;
    expect(await err(call(s.app, `/v1/intents/${unknown}`))).toMatchObject({ code: "NOT_FOUND" });
    const owner = acct(11);
    const x = await signedBuy(owner);
    const built = await data(call(s.app, `/v1/intents/${x.build.intentId}`));
    expect(built).toMatchObject({
      intentId: x.build.intentId,
      owner: owner.address,
      market: m0,
      mode: "eip3009",
      deadline: Number((x.build.intent as { deadline: string }).deadline),
      stored: true,
      modeCurrent: true,
      executed: false,
      relay: null,
    });
    // A broadcast answered with "nonce too low" for a hash the node does not hold: dropped, reservation released.
    const real = (s.deps.services.relay as RelayService).sender;
    const stub = Object.assign(Object.create(real), {
      broadcast: async () => {
        throw new BaseError("nonce too low");
      },
    });
    const stubbed = new RelayService(s.deps, stub);
    const failed = await stubbed
      .relay({ intentId: x.build.intentId as Hex, signature: x.signature }, "test")
      .then(
        () => null,
        (e: { code?: string }) => e.code,
      );
    expect(failed).toBe("UPSTREAM_RPC");
    const [row] = await s.t
      .sql`select id, status, fee_wei, error_code from relays where intent_id = ${Buffer.from((x.build.intentId as string).slice(2), "hex")}`;
    expect([row?.status, row?.fee_wei, row?.error_code]).toEqual(["dropped", null, "NONCE_TAKEN"]);
    const dropped = await data(call(s.app, `/v1/intents/${x.build.intentId}`));
    expect(dropped.relay).toMatchObject({
      relayId: Number(row?.id),
      status: "dropped",
      errorCode: "NONCE_TAKEN",
    });
    expect(typeof (dropped.relay as { createdAt: unknown }).createdAt).toBe("number");
    // The dropped row does not block a resend, and the resend counts against the caps.
    const day = new Date().toISOString().slice(0, 10);
    const count = async () =>
      (
        await s.t
          .sql`select count(*)::int as n from relays where utc_day = ${day} and status in ('sent', 'mined', 'reverted', 'superseded')`
      )[0]?.n as number;
    const before = await count();
    const r = await data(
      post(s, "/v1/trades/relay", { intentId: x.build.intentId, signature: x.signature }),
    );
    expect(r.relayId).toBe(Number(row?.id));
    expect(await waitMined(r.relayId as number)).toBe("mined");
    expect(await count()).toBe(before + 1);
    // The API pins reads to its head, shared for half a second: poll until the read sees the mined block.
    let mined: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      mined = await data(call(s.app, `/v1/intents/${x.build.intentId}`));
      if (mined.executed === true) break;
      await Bun.sleep(50);
    }
    expect(mined).toMatchObject({ executed: true, relay: { status: "mined", errorCode: null } });
    expect((mined.relay as { txHash: string }).txHash).toBe(r.txHash as string);
    // A mined intent blocks a third send.
    expect(
      await err(
        post(s, "/v1/trades/relay", { intentId: x.build.intentId, signature: x.signature }),
      ),
    ).toMatchObject({ code: "RELAY_DUPLICATE" });
  });

  test("a rebuild of the same intent in another mode is refused", async () => {
    const body = {
      market: m0,
      owner: acct(9).address,
      outcome: 1,
      side: "buy",
      shares: 1_000_000n,
      maxTotal: 2_000_000n,
      deadline: Number((await s.chain.client.getBlock()).timestamp) + 300,
      salt: `0x${"42".repeat(32)}`,
    };
    const a = await data(post(s, "/v1/trades/build", { ...body, mode: "eip3009" }));
    const same = await data(post(s, "/v1/trades/build", { ...body, mode: "eip3009" }));
    expect(same.intentId).toBe(a.intentId);
    expect(await err(post(s, "/v1/trades/build", { ...body, mode: "permit2" }))).toMatchObject({
      code: "BAD_REQUEST",
      details: { field: "mode" },
    });
  });

  test("pool build: the holder's exits, with the receiver and the least amount that were asked for", async () => {
    const holder = acct(6).address;
    const to = acct(7).address;
    for (const [body, functionName, args] of [
      [
        { kind: "withdrawInstant", owner: holder, shares: 1_000n, minAssets: 990n },
        "withdrawInstant",
        [1_000n, holder, 990n],
      ],
      [
        { kind: "requestWithdraw", owner: holder, shares: 20_000_000n, receiver: to },
        "requestWithdraw",
        [20_000_000n, to],
      ],
      [{ kind: "claimWithdrawal", receiver: holder }, "claimWithdrawal", [holder]],
    ] as const) {
      const w = await data(post(s, "/v1/pool/build", body));
      const call = w.call as { to: string; data: Hex; value: string };
      expect([w.kind, call.to, call.value]).toEqual([body.kind, s.c.pool, "0"]);
      expect(decodeFunctionData({ abi: housePoolAbi, data: call.data })).toEqual({
        functionName,
        args,
      } as never);
    }
  });

  test("the USDC domain match and its override (D35)", async () => {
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
    const p = await signedBuy(owner, "permit2", 20_000_000n);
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
    expect((await sharesOf()) - before).toBe(20_000_000n);
    const [alert] = await s.t.sql`select code from api_alerts where key = 'usdgModeChanged'`;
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

  // From here on the chain's clock moves to the open of the listed day: these tests stay the last of the file.
  describe("around the open, when trading ends (M9 H1)", () => {
    let open: number;
    let close: number;
    let late: { intentId: string; signature: Hex };
    let early: { number: bigint; timestamp: number };
    const at = async (ts: number) => {
      await s.chain.at(ts);
      while ((await s.deps.chain.head()).timestamp < ts) await Bun.sleep(25); // it is shared for half a second
    };
    const quote = (side: "buy" | "sell") =>
      call(s.app, `/v1/markets/${m0}/quote?outcome=1&shares=1000000&side=${side}`);
    const build = (body: Record<string, unknown> = {}) =>
      post(s, "/v1/trades/build", {
        market: m0,
        owner: acct(6).address,
        outcome: 1,
        side: "buy",
        shares: 1_000_000n,
        ...body,
      });
    const signed = async () => {
      const x = await signedBuy(acct(6));
      return {
        deadline: Number((x.build.intent as { deadline: string }).deadline),
        order: { intentId: x.build.intentId as string, signature: x.signature },
      };
    };
    const rowsOf = async (intentId: string) =>
      (
        await s.t
          .sql`select id from relays where intent_id = ${Buffer.from(intentId.slice(2), "hex")}`
      ).length;
    const halted = () => ({
      code: "MARKET_HALTED",
      details: { market: m0, haltTs: open, closeTs: close },
    });

    beforeAll(async () => {
      const c = await s.chain.client.readContract({
        address: m0,
        abi: iLMSRMarketAbi,
        functionName: "config",
      });
      open = Number(c.openTs);
      close = Number(c.closeTs);
      expect(Number(c.haltTs)).toBe(open);
      await resumeRelay(s.t.sql);
    });

    test("at 8:30 ET, when the void window starts, a buy built in the second of the last trade has gas enough, sent or relayed", async () => {
      const start = open - 3_600;
      const range = s.markets.at(-1) as Address;
      expect(Number((await s.chain.client.getBlock()).timestamp)).toBeLessThan(start - 60);
      await at(start - 30);
      const trade = (market: Address) =>
        send(s.chain, acct(6), market, iLMSRMarketAbi, "buy", [
          1,
          1_000_000n,
          2n ** 255n,
          2n ** 63n,
          ZERO,
        ]);
      await send(s.chain, acct(6), s.usdg, usdgAbi, "approve", [range, 2n ** 255n]);
      const signedRange = await data(
        build({ market: range, owner: acct(9).address, shares: 20_000_000n, mode: "eip3009" }),
      );
      const signature = await acct(9).signTypedData(signedRange.typedData as never);
      await trade(range);
      // The chain's seconds are the clock's: a build that ends in the next one has a larger estimate, and is made again.
      let b: Record<string, unknown>;
      for (let i = 0; ; i++) {
        expect(i).toBeLessThan(10);
        await Bun.sleep(1_010 - (Date.now() % 1_000));
        const second = Math.floor(Date.now() / 1_000);
        await trade(m0);
        b = await data(build({ mode: "direct" }));
        if (Math.floor(Date.now() / 1_000) === second) break;
      }
      const direct = b.direct as { to: Address; data: Hex; gas: string };
      // Both wait for the one block of 8:30:00.
      await s.chain.test.setAutomine(false);
      let hashes: Hex[];
      try {
        const relayed = await data(
          post(s, "/v1/trades/relay", { intentId: signedRange.intentId, signature }),
        );
        const wallet = createWalletClient({
          account: acct(6),
          chain: foundry,
          transport: http(s.chain.rpc),
        });
        const sent = await wallet.sendTransaction({
          to: direct.to,
          data: direct.data,
          gas: BigInt(direct.gas),
        });
        hashes = [sent, relayed.txHash as Hex];
        await s.chain.test.setNextBlockTimestamp({ timestamp: BigInt(start) });
        await s.chain.test.mine({ blocks: 1 });
      } finally {
        await s.chain.test.setAutomine(true);
      }
      expect(b.gasSource).toBe("estimate");
      const runs = await Promise.all(
        hashes.map(async (hash) => {
          const r = await s.chain.client.waitForTransactionReceipt({ hash });
          const { gas } = await s.chain.client.getTransaction({ hash });
          const block = await s.chain.client.getBlock({ blockNumber: r.blockNumber });
          expect([r.status, Number(block.timestamp)]).toEqual(["success", start]);
          expect(r.gasUsed < gas).toBe(true);
          return { used: r.gasUsed, limit: gas };
        }),
      );
      const [own, relayed] = runs as [(typeof runs)[0], (typeof runs)[0]];
      // The estimate and 25% alone would not have been enough: else the test would prove nothing.
      expect(own.used > own.limit - 80_000n).toBe(true);
      expect(relayed.limit <= RELAY_MAX_GAS_DEFAULT).toBe(true);
    });

    test("in the last two minutes: the higher fee is in the quote, the deadline stays before the halt, and a relay lands", async () => {
      await at(open - 90);
      early = await s.deps.chain.head();
      const q = await data(quote("buy"));
      const [gross, fee] = (await s.chain.client.readContract({
        address: m0,
        abi: iLMSRMarketAbi,
        functionName: "quoteBuy",
        args: [1, 1_000_000n, ZERO],
        blockNumber: BigInt(q.block as number),
      })) as readonly [bigint, bigint];
      expect([q.rampActive, q.gross, q.fee]).toEqual([true, gross.toString(), fee.toString()]);
      const x = await signed();
      expect(x.deadline).toBe(open - 1);
      const r = await data(post(s, "/v1/trades/relay", x.order));
      expect(await waitMined(r.relayId as number)).toBe("mined");
    });

    test("in the last seconds a relay could be mined after the halt, at the relayer's cost: it is refused", async () => {
      await at(open - 20);
      const x = await signed();
      late = x.order;
      for (const left of [6, 1]) {
        await at(open - left);
        expect(await err(post(s, "/v1/trades/relay", x.order))).toMatchObject(halted());
      }
      expect([await rowsOf(x.order.intentId), await reverts()]).toEqual([0, 0]);
      // The last second has a quote and leaves a trade no time: the caller's deadline is not what is wrong.
      expect(await data(quote("sell"))).toMatchObject({ rampActive: true, blockTs: open - 1 });
      for (const body of [{}, { side: "sell" }, { mode: "direct" }, { deadline: open + 60 }])
        expect(await err(build(body))).toMatchObject(halted());
      expect(await err(build({ deadline: open - 30 }))).toMatchObject({
        code: "BAD_REQUEST",
        details: { field: "deadline" },
      });
    });

    test("a relay that waits for its turn is checked again when it comes", async () => {
      const real = s.deps.services.relay as RelayService;
      const heads = [open - 60, open];
      let sent = 0;
      const sender = Object.assign(Object.create(real.sender), {
        broadcast: async () => {
          sent += 1;
        },
      });
      const number = await blockNow();
      const head = async () => ({ number, timestamp: heads.shift() ?? open });
      const service = new RelayService({ ...s.deps, chain: { ...s.deps.chain, head } }, sender);
      const e = await service.relay({ ...late, intentId: late.intentId as Hex }, "test").then(
        () => null,
        (x: { code?: string }) => x.code,
      );
      expect([e, sent, heads.length, await rowsOf(late.intentId)]).toEqual([
        "MARKET_HALTED",
        0,
        0,
        0,
      ]);
      // On a chain that keeps the time, a head that stands still before the halt does not keep the relay open.
      const stale = {
        ...s.deps,
        chainId: 4_663,
        now: () => open,
        chain: { ...s.deps.chain, head: async () => ({ number, timestamp: open - 60 }) },
      };
      const late2 = new RelayService(stale, sender).relay(
        { ...late, intentId: late.intentId as Hex },
        "test",
      );
      expect(await late2.catch((x: unknown) => x)).toMatchObject({ code: "MARKET_HALTED" });
    });

    test("from the open until the result: no quote, build or relay, and the market's state is still TRADING", async () => {
      for (const ts of [open, open + 3 * 3_600, close + 60]) {
        await at(ts);
        for (const r of [
          quote("buy"),
          quote("sell"),
          build(),
          build({ side: "sell" }),
          build({ mode: "direct" }),
          post(s, "/v1/trades/relay", late),
        ])
          expect(await err(r)).toMatchObject(halted());
        const m = await data(call(s.app, `/v1/markets/${m0}`));
        expect(m).toMatchObject({ state: "TRADING", live: { state: "TRADING" }, haltTs: open });
        const claims = await data(post(s, "/v1/claims/build", { account: acct(6).address }));
        expect(claims.calls).toEqual([]);
      }
      expect([await rowsOf(late.intentId), await reverts()]).toEqual([0, 0]);
      // The open can come between a build's quote and its simulation.
      const deps = { ...s.deps, chain: { ...s.deps.chain, head: async () => early } };
      const crossing = buildTrade(deps, {
        market: m0,
        owner: acct(6).address,
        outcome: 1,
        side: "buy",
        shares: 1_000_000n,
        slippageBps: 50,
        mode: "auto",
      });
      expect(await crossing.catch((e: unknown) => e)).toMatchObject(halted());
    });
  });
});
