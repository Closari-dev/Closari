// GET /v1/pool: the fields behind the pool page (return, the day's most loss, who funds it, delay in force).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { housePoolAbi, poolCopy, poolMath } from "@closari/core";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { CONTRACTS, SCENARIO as S, seedFull } from "@closari/indexer/testing";
import { type Address, decodeFunctionData, getAddress, type Hex } from "viem";
import { createApp } from "../../src/app.ts";
import { type PoolLiveRead, rpcChain } from "../../src/chain.ts";
import { call, NOW, stubChain, testDeps } from "../support.ts";

const DAY = 86_400;
const bytes = (a: string) => Buffer.from(a.slice(2), "hex");
const E6 = 1_000_000n;
type Window = { from: number; to: number; bps: number } | null;
type Change = {
  navPerShareInstant: { before: string; now: string; changeBps: number | null };
} | null;
type Pool = {
  freeCash: string;
  changes: { days7: Change; days30: Change; note: string };
  poolReturn: { days7: Window; days30: Window; sinceLaunch: Window; note: string };
  sharePrice: {
    launch: string | null;
    launchAt: number | null;
    now: string | null;
    changeBps: number | null;
    note: string;
  };
  deposits: {
    status: string | null;
    cap: string | null;
    room: string | null;
    min: string;
    freezeFrom: number | null;
    reopensAfter: number | null;
    dayBudget: string | null;
    entry: { assets: string; worth: string; costBps: number; fair: boolean };
  };
  queue: { minRequest: string | null };
  disclosure: poolCopy.PoolDisclosure;
  dayLoss: { date: string; markets: number; budget: string } | null;
  funding: { depositor: string | null; note: string };
  timelock: { minDelaySeconds: number | null };
};

describe.skipIf(noPg())("the pool page's fields", () => {
  let empty: TestDb;
  let seeded: TestDb;
  beforeAll(async () => {
    empty = await freshDatabase();
    seeded = await freshDatabase();
    await seedFull(seeded);
  });
  afterAll(async () => {
    await empty?.drop();
    await seeded?.drop();
  });
  beforeEach(async () => {
    await empty.sql`delete from pool_snapshots`;
    block = 0;
  });

  /** A chain whose pool differs from the stub's in these figures. */
  const poolWith = (over: Partial<PoolLiveRead>, more: Parameters<typeof stubChain>[0] = {}) =>
    stubChain({
      pool: async () => ({ ...(await stubChain().pool()), ...over }),
      ...more,
    });
  const get = async (t: TestDb, chain = stubChain(), env = {}): Promise<Pool> => {
    const app = createApp(testDeps(t.sql, { chain }, env));
    const r = await call(app, "/v1/pool");
    expect(r.status).toBe(200);
    return ((await r.json()) as { data: Pool }).data;
  };
  let block = 0;
  /** A snapshot `daysAgo` with this NAV over `shares`; `live` traded markets widen the two NAVs. */
  const snap = (daysAgo: number, nav: bigint, live = 0, shares = 1_000n) =>
    empty.sql`insert into pool_snapshots
      (ts, read_block, trigger, missing, nav_instant, nav_deposit, total_supply, traded_live)
      values (to_timestamp(${String(NOW - daysAgo * DAY)}::double precision), ${++block}, 'tick', false,
        ${String(nav * E6)}::numeric, ${String((nav + BigInt(live) * 500n) * E6)}::numeric,
        ${String(shares * E6)}::numeric, ${live})`;

  test("the return runs between settled moments: an open market's best or worst case never counts", async () => {
    await snap(40, 1_000n);
    await snap(8, 1_050n);
    await snap(7.5, 700n, 3);
    await snap(1, 1_029n);
    await snap(0.1, 400n, 2);
    const { poolReturn } = await get(empty);
    expect(poolReturn.days7).toEqual({ from: NOW - 8 * DAY, to: NOW - DAY, bps: -200 });
    expect(poolReturn.days30).toEqual({ from: NOW - 40 * DAY, to: NOW - DAY, bps: 290 });
    expect(poolReturn.note).toContain("not annualised and not a forecast");
  });

  describe("USDC that the depositor booked without new shares is no profit", () => {
    beforeEach(async () => {
      await empty.sql`delete from pool_events`;
    });
    /** A booking `daysAgo`, after which the pool is worth `nav`. */
    const book = async (daysAgo: number, amount: bigint, nav: bigint) => {
      await snap(daysAgo, nav, 0, 1_000n);
      await empty.sql`insert into pool_events (tx, log_index, block, block_hash, ts, kind, assets)
        values (decode(lpad(${String(block)}, 64, '0'), 'hex'), 0, ${block}, decode(repeat('00', 32), 'hex'),
          to_timestamp(${String(NOW - daysAgo * DAY)}::double precision), 'transferBooked', ${String(amount * E6)}::numeric)`;
    };
    const changes = async () => {
      const { days7, days30 } = (await get(empty)).changes;
      return [days7, days30].map((w) => w?.navPerShareInstant.changeBps ?? null);
    };

    test("the return is that of a deposit at the same moment: only what the pool won or lost after it", async () => {
      await snap(40, 1_000n);
      await snap(8, 1_000n);
      await book(3, 1_000n, 2_000n);
      await snap(1, 1_800n); // a tenth lost since the booking
      const { poolReturn } = await get(empty);
      expect([poolReturn.days7?.bps, poolReturn.days30?.bps]).toEqual([-1_000, -1_000]);
      expect(poolReturn.note).toContain("booked");
    });

    test("bigger than the pool, twice in a window, and with a deposit after it: never below -100%, never a gain", async () => {
      await snap(8, 1_000n);
      await book(6, 9_000n, 10_000n);
      await book(4, 10_000n, 20_000n);
      await snap(2, 40_000n, 0, 2_000n); // 20,000 deposited for as many shares as there were
      expect((await get(empty)).poolReturn.days7?.bps).toBe(0);
      await snap(1, 10_000n, 0, 2_000n);
      expect((await get(empty)).poolReturn.days7?.bps).toBe(-7_500);
    });

    test("the changes in value per share leave it out as well; both values stay as they are", async () => {
      // The chain stub's value per share is 1.0 now.
      await snap(31, 1_000n);
      await book(20, 1_000n, 2_000n);
      await snap(8, 2_000n);
      // Before the 7 days: only the 30-day change holds the booking.
      expect(await changes()).toEqual([-5_000, -5_000]);
      const { days30 } = (await get(empty)).changes;
      expect(days30?.navPerShareInstant).toMatchObject({ before: "1000000", now: "1000000" });
      expect((await get(empty)).changes.note).toContain("booked");
    });

    test("a booking in the block of the earlier value is in that value already", async () => {
      await book(8, 1_000n, 2_000n);
      await snap(1, 2_000n);
      expect((await get(empty)).poolReturn.days7?.bps).toBe(0);
      expect(await changes()).toEqual([-5_000, null]);
    });

    test("without the pool's value at the booking nothing is measured across it", async () => {
      await snap(31, 1_000n);
      await book(20, 1_000n, 2_000n);
      await empty.sql`update pool_snapshots set missing = true, nav_instant = null, nav_deposit = null
        where read_block = ${block}`;
      await snap(8, 2_000n);
      await snap(1, 2_000n);
      const { poolReturn } = await get(empty);
      expect([poolReturn.days7?.bps, poolReturn.days30]).toEqual([0, null]);
      expect(await changes()).toEqual([-5_000, null]);
    });
  });

  test("no return before 7 days of history, and none without a settled moment inside the window", async () => {
    expect((await get(empty)).poolReturn).toMatchObject({ days7: null, days30: null });
    await snap(6.9, 1_000n);
    await snap(1, 1_100n);
    expect((await get(empty)).poolReturn).toMatchObject({ days7: null, days30: null });
    await empty.sql`delete from pool_snapshots`;
    await snap(9, 1_000n);
    await snap(1, 1_100n, 1);
    expect((await get(empty)).poolReturn.days7).toBeNull();
  });

  test("since the launch: from the earliest settled moment, losses as they are, and the price of a share then and now", async () => {
    expect((await get(empty)).poolReturn.sinceLaunch).toBeNull();
    expect((await get(empty)).sharePrice).toMatchObject({ launch: null, launchAt: null });
    await snap(50, 900n, 2); // a traded market was open: no such moment
    await snap(40, 1_250n);
    await snap(1, 1_000n);
    const { poolReturn, sharePrice } = await get(empty);
    expect(poolReturn.sinceLaunch).toEqual({ from: NOW - 40 * DAY, to: NOW - DAY, bps: -2_000 });
    // The chain stub's share is worth 1.0 now.
    expect(sharePrice).toMatchObject({
      launch: "1250000",
      launchAt: NOW - 40 * DAY,
      now: "1000000",
      changeBps: -2_000,
    });
    expect(sharePrice.note).toContain("not annualised and not a forecast");
  });

  describe("deposits", () => {
    const state = async (over: Partial<PoolLiveRead>) => {
      const { deposits: d } = await get(empty, poolWith(over));
      return [d.status, d.cap, d.room];
    };
    test("open, full, closed, frozen, not read", async () => {
      // The stub's pool is worth 301,000 USDC for deposits.
      expect(await state({})).toEqual(["open", "310000000000", "9000000000"]);
      expect(await state({ depositCap: 301_000_000_001n })).toEqual(["open", "301000000001", "1"]);
      expect(await state({ depositCap: 301_000_000_000n })).toEqual(["full", "301000000000", "0"]);
      expect(await state({ depositCap: 10n })).toEqual(["full", "10", "0"]);
      expect(await state({ depositCap: 0n })).toEqual(["closed", "0", "0"]);
      expect(await state({ depositCap: null })).toEqual([null, null, null]);
      // Only the dead shares exist: the opening deposit is the team's.
      expect((await state({ totalSupply: 1_000n }))[0]).toBe("closed");
      expect((await state({ freezeFrom: NOW + 1 }))[0]).toBe("open");
      expect(await state({ freezeFrom: NOW })).toEqual(["frozen", "310000000000", "9000000000"]);
      // Closed says more than frozen.
      expect((await state({ freezeFrom: NOW, depositCap: 0n }))[0]).toBe("closed");
    });

    test("a freeze names its start and the earliest end: five minutes after the bell of the last traded day", async () => {
      const [m] = await seeded.sql`select swept from markets where address = ${bytes(S.m0)}`;
      await seeded.sql`update markets set swept = false where address = ${bytes(S.m0)}`;
      const open = await get(seeded, poolWith({ freezeFrom: S.open - 1_800 }));
      await seeded.sql`update markets set swept = ${m?.swept} where address = ${bytes(S.m0)}`;
      expect(open.deposits).toMatchObject({
        status: "frozen",
        freezeFrom: S.open - 1_800,
        reopensAfter: S.close + 300,
      });
      expect((await get(seeded)).deposits).toMatchObject({ freezeFrom: null, reopensAfter: null });
    });

    test("the minimums, and what the markets of a day can use by the settings in force", async () => {
      const p = await get(empty);
      expect([p.deposits.min, p.queue.minRequest]).toEqual(["12000000", "10000000"]);
      const other = await get(empty, poolWith({ minRequest: null }), {
        POOL_MIN_DEPOSIT: "7000000",
      });
      expect([other.deposits.min, other.queue.minRequest]).toEqual(["7000000", null]);
      expect(p.deposits.dayBudget).toBeNull();
      const [a] = await seeded.sql<{ n: number; above: string; range: string }[]>`
        select count(*)::int as n, sum(budget_above)::text as above, sum(budget_range)::text as range from assets where listed`;
      const template = (strikes: number[], edges: number[], block: number) =>
        seeded.sql`insert into config_events (tx, log_index, block, block_hash, ts, contract, kind, args)
          select decode(lpad(to_hex(${block}::int), 64, '0'), 'hex'), 0, ${block}, block_hash, ts, contract, 'TemplateSet',
            ${JSON.stringify({ strikeBps: strikes, edgeBps: edges })}::text::jsonb from config_events limit 1`;
      const [above, range] = [BigInt(a?.above as string), BigInt(a?.range as string)];
      expect(above).toBeGreaterThan(0n);
      await template([-150, 150], [-150, 150], 900_001);
      expect((await get(seeded)).deposits.dayBudget).toBe((2n * above + range).toString());
      // The launch of 100 USDC: one strike and no range.
      await template([0], [], 900_002);
      const one = await get(seeded);
      expect(one.deposits.dayBudget).toBe(above.toString());
      expect(one.disclosure).toEqual(
        poolCopy.poolDisclosure({
          dayBudget: above,
          maxReservedBps: 4_000,
          delaySeconds: 3_600,
          exitFeeCapBps: 100,
          reservedCapBps: 5_000,
          minRequest: 10_000_000n,
        }),
      );
      await seeded.sql`delete from config_events where block > 900000`;
    });

    const build = async (body: object, chain = stubChain(), env = {}) => {
      const app = createApp(testDeps(seeded.sql, { chain }, env));
      const r = await call(app, "/v1/pool/build", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = (await r.json()) as {
        data?: Record<string, unknown>;
        error?: { code: string; details?: Record<string, unknown> };
      };
      return { status: r.status, data: json.data, error: json.error };
    };
    const deposit = (assets: string, more: object = {}) => ({
      kind: "deposit",
      from: S.alice,
      assets,
      ...more,
    });
    const refusal = async (...args: Parameters<typeof build>) => {
      const { status, error } = await build(...args);
      return [status, error?.code, error?.details];
    };

    test("a deposit comes with its least shares, an exact approval and everything that has to be read", async () => {
      const { data: d } = await build(deposit("100000000"));
      // 100 USDC at 301,000 USDC for 300,000 shares.
      const q = poolMath.depositQuote(await stubChain().pool(), 100_000_000n);
      expect([d?.expectedShares, d?.worthAfter]).toEqual(["99667774", "99667884"]);
      // 99.9% of the shares now.
      expect([d?.minShares, q.minShares]).toEqual(["99568107", 99_568_107n]);
      const c = d?.call as { to: Address; data: Hex };
      expect(c.to).toBe(CONTRACTS.pool);
      expect(decodeFunctionData({ abi: housePoolAbi, data: c.data })).toEqual({
        functionName: "deposit",
        args: [100_000_000n, S.alice, q.minShares],
      });
      expect(d?.approve).toMatchObject({ spender: CONTRACTS.pool, amount: "100000000" });
      const read = d?.disclosure as poolCopy.PoolDisclosure | undefined;
      expect(read?.points).toContain(poolCopy.LOSE_ALL);
      expect(read?.points).toContain(poolCopy.SIMULATION);
      expect(read?.accept).toBe(poolCopy.ACCEPT_RISK);
      // The caller's own least number counts only when it is stricter.
      const least = async (minShares: string) =>
        (await build(deposit("100000000", { minShares, receiver: S.bob }))).data?.minShares;
      expect([await least("5"), await least("99600000")]).toEqual([
        q.minShares.toString(),
        "99600000",
      ]);
    });

    test("what the contract would refuse is refused before anything is signed, with the reason", async () => {
      expect(await refusal(deposit("11999999"))).toEqual([
        422,
        "DEPOSIT_TOO_SMALL",
        { min: "12000000" },
      ]);
      expect((await build(deposit("12000000"))).status).toBe(200);
      expect(await refusal(deposit("9000000001"))).toEqual([
        409,
        "DEPOSIT_CAP_REACHED",
        { cap: "310000000000", room: "9000000000" },
      ]);
      expect((await build(deposit("9000000000"))).status).toBe(200);
      expect(await refusal(deposit("100000000"), poolWith({ depositCap: 0n }))).toEqual([
        409,
        "DEPOSITS_CLOSED",
        undefined,
      ]);
      const frozen = await refusal(deposit("100000000"), poolWith({ freezeFrom: NOW - 1 }));
      expect(frozen.slice(0, 2)).toEqual([409, "DEPOSITS_FROZEN"]);
      expect(frozen[2]).toMatchObject({ freezeFrom: NOW - 1 });
      // Not read is not open.
      expect((await refusal(deposit("100000000"), poolWith({ depositCap: null })))[1]).toBe(
        "UPSTREAM_RPC",
      );
    });

    test("a price stretched by open trades is refused with its figures, and the pool answer shows it", async () => {
      // 1,000 USDC into a pool of 200 whose best case and worst case lie 67 apart.
      const stretched = poolWith({
        totalSupply: 200_000_000n,
        navInstant: 133_124_000n,
        navDeposit: 200_000_000n,
      });
      const [status, code, details] = await refusal(deposit("1000000000"), stretched);
      expect([status, code]).toEqual([409, "DEPOSIT_PRICE_STRETCHED"]);
      const { worth, cost, costBps } = details as { worth: string; cost: string; costBps: number };
      expect(details).toMatchObject({ assets: "1000000000", maxEntryCostBps: 100 });
      expect([Number(worth) + Number(cost), costBps > 300]).toEqual([1_000_000_000, true]);
      // Nobody can agree to more than 3%.
      const more = (maxEntryCostBps: number) => deposit("1000000000", { maxEntryCostBps });
      expect((await refusal(more(300), stretched))[1]).toBe("DEPOSIT_PRICE_STRETCHED");
      expect((await refusal(more(301), stretched))[1]).toBe("BAD_REQUEST");
      // A small trade in a pool of 100: refused by default, built for whoever agrees to the cost.
      const small = poolWith({
        totalSupply: 100_000_000n,
        navInstant: 98_800_000n,
        navDeposit: 100_600_000n,
      });
      expect((await refusal(deposit("20000000"), small))[1]).toBe("DEPOSIT_PRICE_STRETCHED");
      const { data: d } = await build(deposit("20000000", { maxEntryCostBps: 300 }), small);
      expect(d?.entryCostBps).toBeGreaterThan(100);
      expect(Number(d?.minShares)).toBeLessThanOrEqual(Number(d?.expectedShares));
      expect((await get(empty, stretched)).deposits.entry).toMatchObject({
        assets: "100000000",
        fair: false,
      });
      const calm = (await get(empty)).deposits.entry;
      expect([calm.fair, calm.worth]).toEqual([true, "99667884"]);
    });

    test("an instant exit asks for 0.5% less than it pays now, unless the caller says otherwise", async () => {
      const exit = { kind: "withdrawInstant", owner: S.alice, shares: "100000000" };
      const { data: d } = await build(exit);
      expect([d?.expectedAssets, d?.minAssets]).toEqual(["99750000", "99251250"]);
      const c = d?.call as { data: Hex } | undefined;
      const { args } = decodeFunctionData({ abi: housePoolAbi, data: c?.data ?? "0x" });
      expect(args).toEqual([100_000_000n, S.alice, 99_251_250n]);
      expect((await build({ ...exit, minAssets: "7" })).data?.minAssets).toBe("7");
      const down = stubChain({
        pool: async () => {
          throw new Error("no answer");
        },
      });
      // Never an exit without protection; with the caller's own amount it needs no chain.
      expect((await build(exit, down)).status).toBe(500);
      expect((await build({ ...exit, minAssets: "7" }, down)).status).toBe(200);
    });

    test("the team's address: no cap and no minimum bind it, the freeze does", async () => {
      const team = { from: S.funder };
      const closed = poolWith({ depositCap: 0n });
      expect((await build({ ...deposit("1000000"), ...team }, closed)).status).toBe(200);
      const opening = poolWith({ depositCap: 0n, totalSupply: 0n, navDeposit: 0n });
      const { data: d } = await build({ ...deposit("100000000"), ...team }, opening);
      expect(d?.expectedShares).toBe("99999000");
      const frozen = poolWith({ freezeFrom: NOW - 1 });
      expect((await refusal({ ...deposit("100000000"), ...team }, frozen))[1]).toBe(
        "DEPOSITS_FROZEN",
      );
      // Its address could not be read: it is held to everybody's rules.
      const unknown = poolWith(
        { depositCap: 0n },
        {
          depositor: async () => {
            throw new Error("no answer");
          },
        },
      );
      expect((await refusal({ ...deposit("100000000"), ...team }, unknown))[1]).toBe(
        "DEPOSITS_CLOSED",
      );
    });

    test("a queued withdrawal below the contract's minimum names it; the instant one takes any amount", async () => {
      const exit = (kind: string, shares: string) => ({ kind, owner: S.alice, shares });
      expect(await refusal(exit("requestWithdraw", "9999999"))).toEqual([
        422,
        "WITHDRAW_REQUEST_TOO_SMALL",
        { min: "10000000", value: "9999999" },
      ]);
      expect((await build(exit("requestWithdraw", "10000000"))).status).toBe(200);
      expect((await build(exit("withdrawInstant", "1000"))).status).toBe(200);
      // An exit is built whatever the deposits do, and without the chain.
      const down = stubChain({
        pool: async () => {
          throw new Error("no answer");
        },
      });
      expect((await build(exit("requestWithdraw", "1"), down)).status).toBe(200);
    });
  });

  test("an account's own result: in, out and what it holds; none when shares moved by a transfer", async () => {
    const who = `0x${"5a".repeat(20)}` as Address;
    const event = (n: number, kind: string, assets: string, shares: string, receiver = who) =>
      seeded.sql`insert into pool_events (tx, log_index, block, block_hash, ts, kind, account, receiver, assets, shares)
        values (decode(lpad(to_hex(${n}::int), 64, '0'), 'hex'), 0, ${n}, decode(repeat('00', 32), 'hex'), now(), ${kind},
          ${bytes(who)}, ${bytes(receiver)}, ${assets}::numeric, ${shares}::numeric)`;
    const lp = async (balance: bigint) => {
      const chain = stubChain({
        account: async () => ({ ...(await stubChain().account(who)), lpBalance: balance }),
      });
      const app = createApp(testDeps(seeded.sql, { chain }));
      const r = await call(app, `/v1/accounts/${who}`);
      return ((await r.json()) as { data: { lp: Record<string, unknown> } }).data.lp;
    };
    expect(await lp(0n)).toMatchObject({ deposited: "0", transferred: false, result: "0" });
    try {
      // Bought at 1.10, the stub's share is worth 1.0: a loss, shown as one.
      await event(800_001, "deposit", "110000000", "100000000");
      await event(800_002, "withdrawInstant", "19950000", "20000000", S.bob);
      await seeded.sql`insert into withdraw_requests (id, owner, receiver, shares, processed_assets, block)
        values (900001, ${bytes(who)}, ${bytes(who)}, 30000000, null, 800003), (900002, ${bytes(who)}, ${bytes(who)}, 10000000, 10500000, 800004)`;
      expect(await lp(40_000_000n)).toMatchObject({
        deposited: "110000000",
        withdrawn: "30450000",
        queuedValue: "30000000",
        transferred: false,
        result: "-9550000",
      });
      expect(await lp(39_999_999n)).toMatchObject({ transferred: true, result: null });
    } finally {
      await seeded.sql`delete from pool_events where block > 800000`;
      await seeded.sql`delete from withdraw_requests where block > 800000`;
    }
  });

  test("the most a day can cost is the sum of the newest day's budgets; null before any listing", async () => {
    expect((await get(empty)).dayLoss).toBeNull();
    const day = { date: "2026-11-25", markets: 3, budget: "6000000000" };
    expect((await get(seeded)).dayLoss).toEqual(day);
    // An older day's budgets do not count.
    const [old] = await seeded.sql<{ address: Buffer }[]>`select address from markets limit 1`;
    await seeded.sql`update markets set day_id = day_id - 1 where address = ${old?.address as Buffer}`;
    try {
      const two = { ...day, markets: 2, budget: "4000000000" };
      expect((await get(seeded)).dayLoss).toEqual(two);
    } finally {
      await seeded.sql`update markets set day_id = day_id + 1 where address = ${old?.address as Buffer}`;
    }
  });

  test("the delay in force and the team's address are read from the chain; a failed read is null and hides nothing else", async () => {
    const reads: string[] = [];
    const client = (fail: boolean) =>
      ({
        getBlock: async () => ({ number: 40n, timestamp: BigInt(NOW) }),
        readContract: async (q: { address: string; functionName: string }) => {
          reads.push(`${q.functionName}@${q.address}`);
          if (q.functionName === "timelock") return `0x${"71".repeat(20)}`;
          if (q.functionName === "minDelay") {
            if (fail) throw new Error("no answer");
            return 172_800n;
          }
          if (q.functionName === "depositor") {
            if (fail) throw new Error("no answer");
            return `0x${"de".repeat(20)}`;
          }
          if (q.functionName === "limits") return [75, 4_000, 25];
          return 0n;
        },
      }) as never;
    const at = async (fail: boolean) => {
      const app = createApp(testDeps(empty.sql, { chain: rpcChain(client(fail), CONTRACTS) }));
      const r = await call(app, "/v1/pool");
      return ((await r.json()) as { data: Pool }).data;
    };
    const read = await at(false);
    expect(read.timelock).toEqual({ minDelaySeconds: 172_800 });
    expect(read.funding).toEqual({
      depositor: getAddress(`0x${"de".repeat(20)}`),
      note: poolCopy.POOL_FUNDING,
    });
    expect(reads).toContain(`depositor@${CONTRACTS.pool}`);
    expect(reads).toContain(`timelock@${CONTRACTS.pool}`);
    expect(reads).toContain(`minDelay@0x${"71".repeat(20)}`);
    const failed = await at(true);
    expect([failed.timelock.minDelaySeconds, failed.freeCash]).toEqual([null, "0"]);
    expect(failed.funding).toEqual({ depositor: null, note: poolCopy.POOL_FUNDING });
  });
});
