// M5a acceptance (spec §12), on the Chainlink settlement (M8s): one keeper-driven trading day for two tokens on
// anvil, with trades (one with a builder, one relayed through the API), a deposit by the pool's depositor for an LP, whose
// queued withdrawal is refused then paid, a close on an ABOVE strike (tie-zone void), settlement from mock Chainlink rounds, distribution, sweeps
// and claims. An indexer runs alongside; a second one replays from START_BLOCK; the database is checked against the
// chain, and the round-evidence bundles verify at level 1 offline, 2 as stored and 3 at the settlement block.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  poolCopy,
  proof,
  settlement,
  settlementOracleAbi,
} from "@closari/core";
import { refreshPrice1m } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import {
  type Indexer,
  loadIndexerConfig,
  monitorJobs,
  openIndexer,
  rpcMonitorChain,
} from "@closari/indexer";
import { aggregateRefreshed, buy, dump, send, T0, usdgAbi } from "@closari/indexer/testing";
import { createKeeper, type Keeper } from "@closari/keeper";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  placePermit2,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
import { MockRounds } from "@closari/keeper/mock";
import { discoverAll, type Logger, type ServiceContracts, stringifyLine } from "@closari/service";
import { type Address, getAbiItem, parseEventLogs } from "viem";
import { createApp } from "../../src/app.ts";
import { loadApiConfig } from "../../src/config.ts";
import { type ApiDeps, openApi } from "../../src/deps.ts";
import { StreamHub, streamUpgrade } from "../../src/stream.ts";
import { call } from "../support.ts";

const PORT = Number(process.env.SERVICES_E2E_RPC_PORT ?? 18605);
const TICKERS = ["NVDA", "TSLA"];
const WED = 20782;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const TRADER_A = acct(6);
const TRADER_B = acct(7);
const LP = acct(8);
const RECEIVER = acct(9);
const DEPOSITOR = acct(0); // the deployer: the only account the pool takes deposits from (M9 H3)
const FUNDER = acct(3);
const SIGNER = acct(12); // relayed buyer: holds USDG, no ETH
/** The client the API sees behind its (loopback) proxy: a documentation address. */
const CLIENT = { "x-real-ip": "198.51.100.7" };

let chain: Chain;
let c: ServiceContracts;
const tokens: Record<string, Address> = {};
const rounds = new MockRounds();
let keeper: Keeper;
let a: TestDb;
let ixA: Indexer;
let deps: ApiDeps;
let app: ReturnType<typeof createApp>;
let hub: StreamHub;
let server: ReturnType<typeof Bun.serve>;
let monitor: ReturnType<typeof monitorJobs>;
/** Market reads made by the monitor's invariant checks (I1/I2): proof that they ran. */
let monitorMarketReads = 0;
let m0: Address;
let intentId = "";
const noop = () => {};
/** Indexer errors (a failing monitor check or job is logged at error level before any alert). */
const ixErrors: string[] = [];
const ixLog: Logger = (level, msg, fields) => {
  if (level === "error") ixErrors.push(`${msg} ${stringifyLine(fields ?? {})}`);
};
/** Stream messages received by the test's WebSocket client. */
const streamed: Record<string, unknown>[] = [];
let ws: WebSocket | undefined;

const read = <T>(
  address: Address,
  abi: unknown,
  functionName: string,
  args: unknown[] = [],
  blockNumber?: bigint,
) =>
  chain.client.readContract({
    address,
    abi,
    functionName,
    args,
    blockNumber,
  } as never) as Promise<T>;
const markets = async (t: Address) =>
  (
    (await read<{ markets: readonly Address[] }>(c.factory, marketFactoryAbi, "dayInfo", [t, WED]))
      .markets as Address[]
  ).filter((m) => m !== ZERO);
const session = async () => {
  const s = await read<{ openTs: bigint; closeTs: bigint }>(
    c.calendar,
    exchangeCalendarAbi,
    "session",
    [WED],
  );
  return { openTs: Number(s.openTs), closeTs: Number(s.closeTs) };
};
const json = async (r: Response | Promise<Response>) => {
  const body = (await (await r).json()) as { data?: Record<string, unknown>; error?: unknown };
  if (!body.data) throw new Error(`expected data, got ${JSON.stringify(body)}`);
  return body.data;
};
const post = (path: string, body: unknown) =>
  call(app, path, {
    method: "POST",
    headers: { "content-type": "application/json", ...CLIENT },
    body: JSON.stringify(body),
  });
const until = async (pred: () => boolean | Promise<boolean>, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!(await pred()) && Date.now() < end) await Bun.sleep(25);
  return pred();
};

/** Moves the chain to `ts` and waits until the API sees it: it uses a head again for up to half a second. */
async function at(ts: number) {
  await chain.at(ts);
  expect(await until(async () => (await deps.chain.head()).timestamp >= ts)).toBe(true);
}

/** Keeper ticks (and indexer ticks) until 24 s of chain time pass with nothing sent. */
async function idle(max = 40) {
  let quietSince: number | undefined;
  for (let i = 0; i < max; i++) {
    const r = await keeper.tick();
    await ixA.tick();
    if (r.results.some((x) => x.status === "alert" || x.status === "reverted"))
      throw new Error(
        `keeper: ${r.results.map((x) => `${x.action.kind} ${x.status} ${x.errorName ?? ""}`).join("; ")}`,
      );
    if (r.results.some((x) => x.status === "sent")) quietSince = undefined;
    else {
      quietSince ??= r.now;
      if (r.now - quietSince >= 24) return;
    }
    await chain.test.increaseTime({ seconds: 6 });
    await chain.test.mine({ blocks: 1 });
  }
  throw new Error("keeper did not go idle");
}

/** Indexer ticks until it is at the head with nothing left to ingest. */
async function caughtUp(ix: Indexer) {
  for (let i = 0; i < 60; i++) {
    const r = await ix.tick();
    if (r.pages === 0 && r.cursor >= r.head) return;
  }
  throw new Error("indexer did not catch up");
}

/** Critical alerts of a database: open ones only, or every one ever raised (resolved or not). */
const criticals = async (db: TestDb, openOnly: boolean) =>
  (
    await db.sql`select key from (select * from alerts union all select * from api_alerts) a where severity = 'critical' and (resolved_at is null or not ${openOnly})`
  ).map((r) => r.key as string);

/** One run of every monitor job over indexer A (its cheap checks and the invariant sweep); no critical alert is open
 *  after it. */
async function runMonitor() {
  await caughtUp(ixA);
  for (const j of monitor) await j.run(ixA.ctx);
  expect(await criticals(a, true)).toEqual([]);
}

beforeAll(async () => {
  chain = await startAnvil(PORT, T0);
  await chain.at(T0 + 1);
  const factory = await deployLocal(chain.rpc, TICKERS);
  await placePermit2(chain.test);
  c = await discoverAll(chain.client, factory);
  Object.assign(tokens, await tickerTokens(chain.client, c.allowList));
  expect(Object.keys(tokens).sort()).toEqual([...TICKERS].sort());
  for (const w of [TRADER_A, TRADER_B, DEPOSITOR, FUNDER, SIGNER])
    await send(chain, acct(0), c.usdg, usdgAbi, "mint", [w.address, 1_000_000_000_000n]);
  await send(chain, FUNDER, c.usdg, usdgAbi, "approve", [c.router, 2n ** 255n]);
  await send(chain, FUNDER, c.router, feeRouterAbi, "fundBounty", [100_000_000n]);
  keeper = await createKeeper(
    loadConfig({
      RPC_URL: chain.rpc,
      KEEPER_PRIVATE_KEY: keyOf(4),
      FACTORY_ADDRESS: factory,
      MOCK_ROUNDS: "true",
      BOUNTY_CLAIM_MIN: "1",
      LOG_CHUNK_BLOCKS: "5000",
    }),
    { rounds, log: noop },
  );
  a = await freshDatabase();
  ixA = await openIndexer(
    loadIndexerConfig({
      DATABASE_URL: a.url,
      RPC_URL: chain.rpc,
      FACTORY_ADDRESS: factory,
      START_BLOCK: "1",
      RPC_ARCHIVE: "false",
    }),
    { log: ixLog },
  );
  const mc = rpcMonitorChain(chain.client, c);
  monitor = monitorJobs({
    ...mc,
    markets: (addresses, block) => {
      monitorMarketReads += addresses.length;
      return mc.markets(addresses, block);
    },
  });
  deps = await openApi(
    loadApiConfig({
      DATABASE_URL: a.url,
      RPC_URL: chain.rpc,
      FACTORY_ADDRESS: factory,
      RELAYER_PRIVATE_KEY: keyOf(5),
    }),
    { log: noop },
  );
  app = createApp(deps);
  hub = new StreamHub(deps);
  await hub.start();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const r = await streamUpgrade(req, srv, deps, hub);
      return r === null ? app.fetch(req, { peer: srv.requestIP(req)?.address ?? "" }) : r;
    },
    websocket: hub.websocket(),
  });
}, 600_000);

afterAll(async () => {
  if (ws)
    await new Promise<void>((r) => {
      const sock = ws as WebSocket;
      // Already closed (the server went first): onclose would never fire again.
      if (sock.readyState === WebSocket.CLOSED) return r();
      sock.onclose = () => r();
      sock.close();
    });
  await hub?.stop();
  server?.stop(true);
  deps?.stop();
  await deps?.sql.end({ timeout: 5 });
  await ixA?.close();
  await a?.drop();
  await chain?.stop();
});

describe.skipIf(noPg())("services on anvil over one trading day", () => {
  test("Wednesday morning: both tokens are listed, and the API serves the day", async () => {
    await idle();
    let n = 0;
    for (const t of Object.values(tokens)) {
      const ms = await markets(t);
      expect(ms.length).toBeGreaterThan(0);
      n += ms.length;
    }
    await caughtUp(ixA);
    const list = (await (await call(app, "/v1/markets?date=2026-11-25&limit=500")).json()) as {
      data: { address: string }[];
    };
    expect(list.data.length).toBe(n);
  }, 300_000);

  test("trades with a builder; API quotes equal the chain's exactly", async () => {
    for (const t of Object.values(tokens))
      for (const m of (await markets(t)).slice(0, 3)) {
        await buy(chain, TRADER_A, c.usdg, m, 1, 20_000_000n, FUNDER.address);
        await buy(chain, TRADER_B, c.usdg, m, 0, 10_000_000n);
      }
    await ixA.tick();
    m0 = (await markets(tokens.NVDA as Address))[0] as Address;
    const cases: [number, bigint, "buy" | "sell", Address | undefined][] = [
      [0, 1_000_000n, "buy", undefined],
      [1, 7_000_000n, "buy", TRADER_A.address],
      [0, 25_000_000n, "buy", SIGNER.address],
      [1, 5_000_000n, "sell", TRADER_A.address],
      [0, 3_000_000n, "sell", TRADER_B.address],
    ];
    for (const [outcome, shares, side, account] of cases) {
      const q = await json(
        call(
          app,
          `/v1/markets/${m0}/quote?outcome=${outcome}&shares=${shares}&side=${side}${account ? `&account=${account}` : ""}`,
          { headers: CLIENT },
        ),
      );
      const [gross, fee] = await read<readonly [bigint, bigint]>(
        m0,
        iLMSRMarketAbi,
        side === "buy" ? "quoteBuy" : "quoteSell",
        [outcome, shares, account ?? ZERO],
        BigInt(q.block as number),
      );
      expect([q.gross, q.fee]).toEqual([gross.toString(), fee.toString()]);
      const p = await read<readonly bigint[]>(
        m0,
        iLMSRMarketAbi,
        "prices",
        [],
        BigInt(q.block as number),
      );
      expect(q.pricesWad).toEqual(p.map(String));
    }
  }, 300_000);

  test("a relayed EIP-3009 buy: built, signed by a test key, relayed, mined, reported by the intents endpoint and streamed", async () => {
    // The stream client subscribes first; a malformed message after the subscribe is answered only once the
    // subscribe is done (one connection's messages are handled in order).
    const sock = new WebSocket(`ws://127.0.0.1:${server.port}/v1/stream`, {
      headers: CLIENT,
    } as never);
    ws = sock;
    sock.onmessage = (e) => streamed.push(JSON.parse(String(e.data)));
    await new Promise<void>((resolve, reject) => {
      sock.onopen = () => resolve();
      sock.onerror = () => reject(new Error("stream refused"));
    });
    sock.send(JSON.stringify({ op: "subscribe", channels: [`trades:${m0}`] }));
    sock.send("sync");
    expect(await until(() => streamed.some((m) => m.type === "error"))).toBe(true);

    const built = await json(
      post("/v1/trades/build", {
        market: m0,
        owner: SIGNER.address,
        outcome: 1,
        side: "buy",
        shares: "3000000",
      }),
    );
    expect(built.mode).toBe("eip3009");
    intentId = built.intentId as string;
    const signature = await SIGNER.signTypedData(built.typedData as never);
    const relayed = await json(post("/v1/trades/relay", { intentId, signature }));
    const relayId = relayed.relayId as number;
    const status = async () =>
      (await a.sql`select status from relays where id = ${relayId}`)[0]?.status as string;
    expect(await until(async () => (await status()) !== "sent", 30_000)).toBe(true);
    expect(await status()).toBe("mined");
    expect(await read<bigint>(m0, iLMSRMarketAbi, "shares", [SIGNER.address, 1])).toBe(3_000_000n);
    // GET /v1/intents/:intentId: executed (the nonce is used at the API's pinned head) and the relay mined.
    let intent: Record<string, unknown> = {};
    expect(
      await until(async () => {
        intent = await json(call(app, `/v1/intents/${intentId}`, { headers: CLIENT }));
        return intent.executed === true;
      }, 10_000),
    ).toBe(true);
    expect(intent).toMatchObject({
      mode: "eip3009",
      executed: true,
      relay: { status: "mined", errorCode: null, txHash: relayed.txHash },
    });
    // The indexer commits the trade; its NOTIFY reaches the subscriber.
    await caughtUp(ixA);
    const mine = () =>
      streamed.find(
        (m) =>
          m.type === "trade" &&
          String(m.owner).toLowerCase() === SIGNER.address.toLowerCase() &&
          m.tx === relayed.txHash,
      );
    expect(await until(() => mine() !== undefined)).toBe(true);
    expect(mine()).toMatchObject({ isBuy: true, outcome: 1, shares: "3000000" });
  }, 300_000);

  test("the depositor funds an LP, who queues a withdrawal to a receiver that is then frozen", async () => {
    const pool = await json(call(app, "/v1/pool", { headers: CLIENT }));
    expect(pool.funding).toEqual({
      depositor: DEPOSITOR.address,
      note: poolCopy.POOL_FUNDING,
    });
    await send(chain, DEPOSITOR, c.usdg, usdgAbi, "approve", [c.pool, 2n ** 255n]);
    const deposit = [10_000_000_000n, LP.address, 0n];
    await send(chain, DEPOSITOR, c.pool, housePoolAbi, "deposit", deposit);
    const shares = await read<bigint>(c.pool, housePoolAbi, "balanceOf", [LP.address]);
    await send(chain, LP, c.pool, housePoolAbi, "requestWithdraw", [shares / 2n, RECEIVER.address]);
    await send(chain, acct(0), c.usdg, usdgAbi, "setFrozen", [RECEIVER.address, true]);
    await runMonitor();
  }, 300_000);

  test("USDG by a plain transfer is an info until the depositor books it, and the booking is indexed", async () => {
    const infos = async () =>
      (
        await a.sql`select key, resolved_at is null as open from alerts where severity = 'info'`
      ).map((r) => [r.key, r.open]);
    await send(chain, acct(0), c.usdg, usdgAbi, "mint", [c.pool, 500_000_000n]);
    await runMonitor();
    expect(await infos()).toEqual([["poolUnbooked", true]]);
    await send(chain, DEPOSITOR, c.pool, housePoolAbi, "bookTransfer", []);
    await runMonitor();
    expect(await infos()).toEqual([["poolUnbooked", false]]);
    expect(
      (await a.sql`select assets::text as v from pool_events where kind = 'transferBooked'`).map(
        (r) => r.v,
      ),
    ).toEqual(["500000000"]);
  }, 300_000);

  test("the session: no trade is possible, the monitor's checks run in sync, and no alert is critical", async () => {
    const s = await session();
    const quote = () =>
      call(app, `/v1/markets/${m0}/quote?outcome=1&shares=1000000&side=sell`, { headers: CLIENT });
    await at(s.openTs - 60);
    expect(await json(quote())).toMatchObject({ rampActive: true, haltTs: s.openTs });
    await at(s.openTs + 5);
    await idle();
    const refused = await quote();
    expect([refused.status, await refused.json()]).toMatchObject([
      409,
      { error: { code: "MARKET_HALTED", details: { haltTs: s.openTs, closeTs: s.closeTs } } },
    ]);
    await runMonitor();
    // The invariant checks (I1/I2) read the live markets: the monitor is in sync and did run them.
    expect(monitorMarketReads).toBeGreaterThan(0);
  }, 300_000);

  test("settlement opens: NVDA closes on an ABOVE strike (tie zone), TSLA from the mock walk; settlement, distribution, sweeps, claims", async () => {
    const s = await session();
    const nvda = tokens.NVDA as Address;
    let edge = 0n;
    for (const m of await markets(nvda)) {
      const k = await read<{ kind: number; edges: readonly bigint[] }>(m, iLMSRMarketAbi, "config");
      if (Number(k.kind) === 0) {
        edge = k.edges[0] as bigint;
        break;
      }
    }
    expect(edge).toBeGreaterThan(0n);
    rounds.plan = (req) => (req.dayId === WED && req.token === nvda ? { price8: edge } : undefined);
    await chain.at(s.closeTs + settlement.SETTLE_DELAY + 5);
    await idle();
    rounds.plan = undefined;
    for (const t of Object.values(tokens)) {
      const r = await read<{ final_: boolean; roundId: bigint; dayVoid: number }>(
        c.oracle,
        settlementOracleAbi,
        "closeResult",
        [t, WED],
      );
      expect([r.final_, r.dayVoid]).toEqual([true, 0]);
      expect(r.roundId).toBeGreaterThan(0n);
      for (const m of await markets(t))
        expect(await read<number>(m, iLMSRMarketAbi, "state")).not.toBe(0);
    }
    expect(
      await read<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [RECEIVER.address]),
    ).toBeGreaterThan(0n);
    await runMonitor();
  }, 600_000);

  test("the tied market pays its opening prices, not the moved ones: on the chain, in the tables and in the API", async () => {
    await caughtUp(ixA);
    const E18 = 10n ** 18n;
    // This market of NVDA was traded on both sides, so its price has left the opening.
    const { priorWad: opening } = await read<{ priorWad: readonly bigint[] }>(
      m0,
      iLMSRMarketAbi,
      "config",
    );
    const average = await a.sql<{ p: string }[]>`
      select price_wad::text as p from price_points where market = ${Buffer.from(m0.slice(2), "hex")}
      and outcome = 1 order by ts desc, block desc, log_index desc limit 1`;
    expect(BigInt(average[0]?.p as string)).not.toBe(opening[1] as bigint);
    const [, reason, prices] = await read<readonly [number, number, readonly bigint[]]>(
      m0,
      iLMSRMarketAbi,
      "finalInfo",
    );
    expect([settlement.voidReasonName(Number(reason)), prices]).toEqual(["TIE_ZONE", opening]);
    const m = await json(call(app, `/v1/markets/${m0}`, { headers: CLIENT }));
    expect(m).toMatchObject({
      state: "VOIDED",
      voidReason: "TIE_ZONE",
      winner: null,
      priorWad: opening.map(String),
      voidPricesWad: opening.map(String),
    });

    // What each trader was owed the block before the claim, what the claim paid, and what the tables say.
    const claims = await chain.client.getLogs({
      address: m0,
      event: getAbiItem({ abi: iLMSRMarketAbi, name: "Claimed" }),
      fromBlock: 0n,
    });
    expect(claims.length).toBeGreaterThanOrEqual(2);
    for (const l of claims) {
      const account = l.args.account as Address;
      const before = (l.blockNumber as bigint) - 1n;
      const held = await Promise.all(
        opening.map((_, k) => read<bigint>(m0, iLMSRMarketAbi, "shares", [account, k], before)),
      );
      const [row] = await a.sql<{ claimed: string }[]>`
        select claimed::text from pnl where market = ${Buffer.from(m0.slice(2), "hex")}
        and account = ${Buffer.from(account.slice(2), "hex")}`;
      const shares = held.reduce((sum, x, k) => sum + (x * (opening[k] as bigint)) / E18, 0n);
      const due = await read<bigint>(m0, iLMSRMarketAbi, "claimable", [account], before);
      expect(due).toBeGreaterThan(shares); // the fees come back too
      expect([l.args.amount, BigInt(row?.claimed as string)]).toEqual([due, due]);
      expect(await read<bigint>(m0, iLMSRMarketAbi, "claimable", [account])).toBe(0n);
    }
    // The pool has its whole budget back: buyers have paid at least the opening prices.
    const [swept] = await a.sql<{ budget: string; back: string }[]>`
      select budget::text, swept_to_pool::text as back from markets where address = ${Buffer.from(m0.slice(2), "hex")}`;
    expect(BigInt(swept?.back as string)).toBeGreaterThanOrEqual(BigInt(swept?.budget as string));
  }, 300_000);

  test("after the unfreeze the deferred LP payout is pushed; the builder claims its rebates", async () => {
    await send(chain, acct(0), c.usdg, usdgAbi, "setFrozen", [RECEIVER.address, false]);
    await chain.test.increaseTime({ seconds: 600 });
    await chain.test.mine({ blocks: 1 });
    await idle();
    expect(await read<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [RECEIVER.address])).toBe(0n);
    const all = [
      ...(await markets(tokens.NVDA as Address)),
      ...(await markets(tokens.TSLA as Address)),
    ];
    const r = await send(chain, FUNDER, c.router, feeRouterAbi, "claimBuilder", [
      FUNDER.address,
      all,
    ]);
    const ev = parseEventLogs({ abi: feeRouterAbi, logs: r.logs, eventName: "BuilderClaimed" });
    expect(ev.length).toBe(1);
    await caughtUp(ixA);
    const [sum] = await a.sql`
      select coalesce(sum(amount), 0)::text as s from builder_accruals
      where builder = ${Buffer.from(FUNDER.address.slice(2), "hex")} and claimed`;
    expect(sum?.s).toBe(String(ev[0]?.args.amount));
    await runMonitor();
  }, 300_000);

  test("a second indexer from START_BLOCK ends with identical tables, and the tables match the chain", async () => {
    await caughtUp(ixA);
    await caughtUp(ixA); // the bundle job runs after the last page
    const b = await freshDatabase();
    const ixB = await openIndexer(
      loadIndexerConfig({
        DATABASE_URL: b.url,
        RPC_URL: chain.rpc,
        FACTORY_ADDRESS: c.factory,
        START_BLOCK: "1",
        RPC_ARCHIVE: "false",
      }),
      { log: ixLog },
    );
    try {
      await caughtUp(ixB);
      await caughtUp(ixB); // the bundle job runs after the last page
      // Anvil's clock is weeks behind the wall clock, so every bucket of the day is below price_1m's watermark (set by
      // indexer A's first refresh): trades after that show in the aggregate only once Timescale's one-minute policy has
      // refreshed them. Both aggregates are refreshed now (retrying past a concurrent policy run) so they compare.
      // The live aggregate's lag below the watermark is accepted (bounded by the policy interval): this refresh compares the aggregate's definition, not its freshness.
      for (const ix of [ixA, ixB]) await aggregateRefreshed(ix.ctx);
      for (const db of [a, b])
        expect(await refreshPrice1m(db.sql, null, { attempts: 30, backoffMs: 100 })).toBe(true);
      expect(await dump(b.sql)).toEqual(await dump(a.sql));

      const sql = b.sql;
      const hex = (x: Buffer) => `0x${x.toString("hex")}` as Address;
      // Markets and states
      for (const m of await sql<
        { address: Buffer; state: number }[]
      >`select address, state from markets`)
        expect(Number(await read<number>(hex(m.address), iLMSRMarketAbi, "state"))).toBe(m.state);
      // Trades and price points
      const known = new Set(
        (await sql<{ address: Buffer }[]>`select address from markets`).map((m) =>
          hex(m.address).toLowerCase(),
        ),
      );
      const tradeLogs = (
        await chain.client.getLogs({
          event: getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" }),
          fromBlock: 0n,
        })
      ).filter((l) => known.has(l.address.toLowerCase()));
      expect(Number((await sql`select count(*)::int as n from trades`)[0]?.n)).toBe(
        tradeLogs.length,
      );
      const points = tradeLogs.reduce((s, l) => s + (l.args.pricesWad?.length ?? 0), 0);
      expect(Number((await sql`select count(*)::int as n from price_points`)[0]?.n)).toBe(points);
      // Positions against shares()
      for (const p of await sql<
        { market: Buffer; owner: Buffer; outcome: number; shares: string }[]
      >`select market, owner, outcome, shares::text from positions`)
        expect(
          (
            await read<bigint>(hex(p.market), iLMSRMarketAbi, "shares", [hex(p.owner), p.outcome])
          ).toString(),
        ).toBe(p.shares);
      // Claims, and P&L at final equals claims
      const claimed = (
        await chain.client.getLogs({
          event: getAbiItem({ abi: iLMSRMarketAbi, name: "Claimed" }),
          fromBlock: 0n,
        })
      ).filter((l) => known.has(l.address.toLowerCase()));
      expect(
        Number((await sql`select count(*)::int as n from claims where status = 'paid'`)[0]?.n),
      ).toBe(claimed.length);
      for (const r of await sql<
        { paid: string; received: string; claimed: string; result_at_final: string }[]
      >`
          select p.paid::text, p.received::text, p.claimed::text, p.result_at_final::text from pnl p
          join markets m on m.address = p.market where m.state <> 0 and p.claim_status = 'paid'`)
        expect(BigInt(r.result_at_final)).toBe(
          BigInt(r.received) + BigInt(r.claimed) - BigInt(r.paid),
        );
      // Settlements and bundles: Chainlink round evidence, level 2 as stored, the tie zone recomputed.
      const bundles = await sql<
        {
          level: number;
          recompute_ok: boolean;
          verify_ok: boolean;
          rpc: string;
          bundle: proof.Bundle;
        }[]
      >`select level, recompute_ok, verify_ok, rpc, bundle from proof_bundles where day_id = ${WED}`;
      expect(bundles.length).toBe(2);
      for (const x of bundles) {
        expect([x.level, x.recompute_ok, x.verify_ok, x.rpc]).toEqual([2, true, true, "current"]);
        expect([x.bundle.close.finalKind, x.bundle.close.round?.ageAtBellSec]).toEqual([
          "settled",
          30,
        ]);
        expect(x.bundle.markets.every((m) => m.recomputed?.matches)).toBe(true);
        // Offline the record alone is level 1; at the settlement block (anvil keeps every block's state) level 3.
        expect((await proof.verifyBundle(x.bundle)).level).toBe(1);
        const v3 = await proof.verifyBundle(x.bundle, proof.viemChainReader(chain.client, true));
        expect([v3.level, v3.ok, v3.rpc]).toEqual([3, true, "archive"]);
      }
      const nv = bundles.find((x) => x.bundle.ticker === "NVDA");
      expect(
        nv?.bundle.markets.some((m) => m.voidReason === "TIE_ZONE" && m.recomputed?.matches),
      ).toBe(true);
      // The API serves the bundle with the same verdict, and the status page lists both days.
      const st = await json(call(app, `/v1/settlements/NVDA/${WED}`, { headers: CLIENT }));
      expect(st.summary).toMatchObject({
        level: 2,
        verifyOk: true,
        recomputeOk: true,
        rpc: "current",
      });
      const status = (await json(call(app, "/v1/status", { headers: CLIENT }))) as {
        settlement: Record<string, unknown>[];
      };
      const wed = status.settlement.filter((r) => r.date === "2026-11-25");
      expect(wed.map((r) => [r.ticker, r.final, r.roundAgeAtBellSec, r.proofLevel])).toEqual([
        ["NVDA", true, 30, 2],
        ["TSLA", true, 30, 2],
      ]);
      expect(wed.every((r) => !("tier" in r))).toBe(true);
      // Pool snapshots equal navInstant / navDeposit at their blocks
      for (const s of await sql<{ read_block: string; nav_instant: string; nav_deposit: string }[]>`
          select read_block::text, nav_instant::text, nav_deposit::text from pool_snapshots
          where not missing and trigger = 'event' order by read_block limit 12`) {
        expect(
          (
            await read<bigint>(c.pool, housePoolAbi, "navInstant", [], BigInt(s.read_block))
          ).toString(),
        ).toBe(s.nav_instant);
        expect(
          (
            await read<bigint>(c.pool, housePoolAbi, "navDeposit", [], BigInt(s.read_block))
          ).toString(),
        ).toBe(s.nav_deposit);
      }
      // Fee distributions
      const dist = await chain.client.getLogs({
        address: c.router,
        event: getAbiItem({ abi: feeRouterAbi, name: "Distributed" }),
        fromBlock: 0n,
      });
      expect(Number((await sql`select count(*)::int as n from fee_distributions`)[0]?.n)).toBe(
        dist.length,
      );
      // The refused-then-paid LP payout: events stored, the owed amount read live (D20).
      // A claim refused again re-emits WithdrawDeferred (spec §4), so only the shape is fixed: deferred first, claimed
      // last.
      const kinds = (
        await sql`select kind from pool_events where kind in ('withdrawDeferred', 'withdrawClaimed') order by block, log_index`
      ).map((r) => r.kind);
      expect([kinds[0], kinds.at(-1)]).toEqual(["withdrawDeferred", "withdrawClaimed"]);
      const acc = (await json(
        call(app, `/v1/accounts/${RECEIVER.address}`, { headers: CLIENT }),
      )) as {
        lp: { owedWithdrawal: string };
      };
      expect(acc.lp.owedWithdrawal).toBe("0");
      // The monitor ran over the whole day: no check failed, and no critical alert was ever raised in either database
      // (counted whatever its resolved_at, so one raised and later resolved is caught too).
      await runMonitor();
      // Indexer B gets its own monitor (its jobs keep per-database state).
      for (const j of monitorJobs(rpcMonitorChain(chain.client, c))) await j.run(ixB.ctx);
      expect(await criticals(b, true)).toEqual([]);
      expect(ixErrors).toEqual([]);
      for (const db of [a, b]) expect(await criticals(db, false)).toEqual([]);
    } finally {
      await ixB.close();
      await b.drop();
    }
  }, 600_000);
});
