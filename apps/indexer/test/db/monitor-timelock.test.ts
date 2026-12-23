import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { housePoolAbi, timelock } from "@closari/core";
import { getState, setState } from "@closari/db";
import { freshDatabase, noPg, type TestDb } from "@closari/db/testing";
import { acct, type Chain, startAnvil } from "@closari/keeper/anvil";
import { createAlerts } from "@closari/service";
import {
  type Account,
  type Address,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  parseAbi,
  zeroAddress,
} from "viem";
import { foundry } from "viem/chains";
import type { IndexerCtx } from "../../src/context.ts";
import {
  OVERLAP,
  rpcTimelockChain,
  STATE,
  type TimelockChain,
  timelockJob,
} from "../../src/monitor/timelock.ts";
import { chainReader } from "../../src/reader.ts";
import { CONTRACTS, stubReader, T0, testCtx } from "../support/index.ts";

const PORT = Number(process.env.TIMELOCK_TEST_RPC_PORT ?? 18604);
const MODE = `0x01000000000078210001${"00".repeat(22)}` as Hex;
const ANYONE = "0x0303030303030303030303030303030303030303" as Address;
const HOUR = 3_600;
const artifact = JSON.parse(
  readFileSync(
    join(import.meta.dir, "../../../../contracts/out/Timelock.sol/Timelock.json"),
    "utf8",
  ),
) as { bytecode: { object: Hex } };
const initializeAbi = parseAbi([
  "function initialize(uint256 delay, address admin, address[] proposers, address[] executors, address[] cancellers)",
]);
const batchType = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
  { type: "bytes" },
] as const;

/** Solady's own Timelock on anvil, as at launch: the owner proposes, owner and guardian cancel, anyone executes. */
describe.skipIf(noPg())("the timelock monitor (launch design §8.3)", () => {
  const [owner, guardian, stranger] = [acct(1), acct(2), acct(3)];
  let chain: Chain;
  const dbs: TestDb[] = [];
  beforeAll(async () => {
    chain = await startAnvil(PORT, T0);
  }, 60_000);
  afterAll(async () => {
    for (const t of dbs) await t.drop();
    await chain?.stop();
  });

  const send = async (from: Account, tx: { to?: Address; data: Hex }) => {
    const wallet = createWalletClient({
      account: from,
      chain: foundry,
      transport: http(chain.rpc),
    });
    const hash = await wallet.sendTransaction(tx);
    const r = await chain.client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error("the transaction reverted");
    return r;
  };
  const now = async () => Number((await chain.client.getBlock()).timestamp);
  const later = async (s: number) => chain.at((await now()) + s);

  /** A timelock of its own for each test, and a monitor that watches it. */
  async function setup(delay: number, over: { chainId?: number; finalDelayBy?: string } = {}) {
    const { contractAddress } = await send(owner, { data: artifact.bytecode.object });
    const at = contractAddress as Address;
    const from = await chain.client.getBlockNumber({ cacheTime: 0 });
    const args = [
      BigInt(delay),
      zeroAddress,
      [owner.address],
      [ANYONE],
      [owner.address, guardian.address],
    ] as const;
    await send(owner, {
      to: at,
      data: encodeFunctionData({ abi: initializeAbi, functionName: "initialize", args }),
    });
    const t = await freshDatabase();
    dbs.push(t);
    const posts: Record<string, unknown>[] = [];
    const ix = await testCtx(t, stubReader(), { chainId: over.chainId ?? 31337 });
    ix.reader = chainReader(chain.client, CONTRACTS, () => {});
    ix.cfg = { ...ix.cfg, startBlock: from, timelockFinalDelayBy: over.finalDelayBy };
    (ix.alerts as { sink: unknown }).sink = createAlerts({
      log: () => {},
      webhooks: { critical: "https://hook.example/c", warn: "https://hook.example/w" },
      fetch: (async (url: string, o: { body: string }) => {
        posts.push({ url, ...JSON.parse(o.body) });
        return new Response();
      }) as never,
    });
    const port = rpcTimelockChain(chain.client, async () => at);
    const run = (p: TimelockChain = port, x: IndexerCtx = ix) =>
      timelockJob({
        timelock: p,
        heads: async () => ({
          primary: await chain.client.getBlockNumber({ cacheTime: 0 }),
          secondary: null,
          secondaryDown: false,
        }),
      } as never).run(x);
    let salt = 0;
    const data = (calls: { to: Address; value?: bigint; data: Hex }[]) =>
      encodeAbiParameters(batchType, [
        calls.map((c) => ({ value: 0n, ...c })),
        encodeAbiParameters(
          [{ type: "bytes32" }, { type: "uint256" }],
          [`0x${"00".repeat(32)}`, BigInt(++salt)],
        ),
      ]);
    const act = (from: Account, functionName: string, a: unknown[]) =>
      send(from, {
        to: at,
        data: encodeFunctionData({ abi: timelock.timelockAbi, functionName, args: a } as never),
      });
    const setDelay = (s: number) => ({
      to: at,
      data: encodeFunctionData({
        abi: timelock.timelockAbi,
        functionName: "setMinDelay",
        args: [BigInt(s)],
      }),
    });
    return {
      at,
      t,
      ix,
      port,
      posts,
      run,
      data,
      setDelay,
      propose: async (executionData: Hex, wait = delay) => {
        await act(owner, "propose", [MODE, executionData, BigInt(wait)]);
        return {
          id: keccak256(
            encodeAbiParameters(
              [{ type: "bytes32" }, { type: "bytes32" }],
              [MODE, keccak256(executionData)],
            ),
          ),
          ready: (await now()) + wait,
        };
      },
      execute: (executionData: Hex) => act(stranger, "execute", [MODE, executionData]),
      cancel: (id: Hex) => act(guardian, "cancel", [id]),
      open: async () =>
        (
          await t.sql`select key, severity from alerts where source = 'monitor' and resolved_at is null order by key`
        ).map((r) => `${r.key} ${r.severity}`),
      row: async (key: string) => (await t.sql`select * from alerts where key = ${key}`)[0],
    };
  }
  const limits = (budget: number) => ({
    to: CONTRACTS.pool,
    data: encodeFunctionData({
      abi: housePoolAbi,
      functionName: "setLimits",
      args: [budget, 5_000, 50],
    }),
  });

  test("a proposal is a critical alert at once: what it does, its id, and from when anyone can execute it; it ends when cancelled", async () => {
    const s = await setup(HOUR);
    await s.run();
    expect(await s.open()).toEqual([]);
    const p = await s.propose(s.data([limits(200), s.setDelay(0)]));
    await s.run();
    const key = `timelockProposed:${p.id}:${p.ready}`;
    expect(await s.open()).toEqual([`${key} critical`]);
    const when = new Date(p.ready * 1_000).toISOString();
    const text = `Pool limits: at most 2% of the pool for one market and 50% for all open ones; exit fee 0.5%. THE TIMELOCK'S DELAY BECOMES 0: later changes take effect at once.`;
    const row = await s.row(key);
    expect(row?.msg).toBe(
      `Timelock proposal, open to anyone's execution from ${when.slice(0, 16).replace("T", " ")} UTC: ${text}`,
    );
    expect(row?.detail).toMatchObject({ operation: p.id, executableAt: when });
    expect(row?.detail.calls).toHaveLength(2);
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toMatchObject({
      url: "https://hook.example/c",
      code: "timelockProposed",
      operation: p.id,
      executableAt: when,
    });
    await s.run();
    expect(s.posts).toHaveLength(1); // still open, told once
    await s.cancel(p.id);
    await s.run();
    expect(await s.open()).toEqual([]);
    expect(s.posts).toHaveLength(1);
  });

  test("the same operation proposed again after a cancellation is told again, within the hour too", async () => {
    const s = await setup(HOUR);
    await s.run();
    const data = s.data([limits(200)]);
    const one = await s.propose(data);
    await s.run();
    await s.cancel(one.id);
    await later(60);
    const two = await s.propose(data);
    expect(two.id).toBe(one.id);
    await s.run();
    expect(await s.open()).toEqual([`timelockProposed:${two.id}:${two.ready} critical`]);
    expect(s.posts.map((x) => x.alert)).toEqual([
      `timelockProposed:${one.id}:${one.ready}`,
      `timelockProposed:${two.id}:${two.ready}`,
    ]);
  });

  test("proposed and executed between two runs, or while the monitor was down: told all the same", async () => {
    const s = await setup(0);
    await s.run();
    const data = s.data([limits(200)]);
    const p = await s.propose(data);
    await s.execute(data);
    await s.run();
    expect(s.posts.map((x) => x.alert)).toEqual([`timelockProposed:${p.id}:${p.ready}`]);
    expect(await s.open()).toEqual([]); // over by now, and in the history
    const ended = async () => (await s.row(`timelockProposed:${p.id}:${p.ready}`))?.resolved_at;
    const at = await ended();
    expect(at).toBeString();
    // Its blocks are looked at again, but it is no news then.
    for (let i = 0; i < 3; i++) await s.run();
    expect(s.posts).toHaveLength(1);
    expect(await ended()).toBe(at);
  });

  test("the opening run looks at the whole past: what still waits is told, what was executed before it is not", async () => {
    const s = await setup(0);
    const setupBatch = s.data([limits(200), s.setDelay(HOUR)]);
    await s.propose(setupBatch);
    await s.execute(setupBatch);
    const p = await s.propose(s.data([limits(100)]), HOUR);
    await s.run();
    expect(await s.open()).toEqual([`timelockProposed:${p.id}:${p.ready} critical`]);
    expect(s.posts).toHaveLength(1);
  });

  test("once its waiting time is over and nobody executed or cancelled it, a proposal has a warning of its own", async () => {
    const s = await setup(HOUR);
    await s.run();
    const data = s.data([limits(200)]);
    const p = await s.propose(data);
    await later(HOUR - 60);
    await s.run();
    const proposed = `timelockProposed:${p.id}:${p.ready} critical`;
    expect(await s.open()).toEqual([proposed]);
    await later(60);
    await s.run();
    expect(await s.open()).toEqual([proposed, `timelockUnexecuted:${p.id}:${p.ready} warn`]);
    expect(s.posts.at(-1)).toMatchObject({ url: "https://hook.example/w", operation: p.id });
    await s.execute(data);
    await s.run();
    expect(await s.open()).toEqual([]);
  });

  test("a proposal from before a longer delay keeps its own time, and is warned about by that", async () => {
    const s = await setup(HOUR);
    const p = await s.propose(s.data([limits(200)]));
    const longer = s.data([s.setDelay(48 * HOUR)]);
    await s.propose(longer);
    await later(HOUR);
    await s.execute(longer);
    await s.run();
    expect(await s.open()).toEqual([
      `timelockProposed:${p.id}:${p.ready} critical`,
      `timelockUnexecuted:${p.id}:${p.ready} warn`,
    ]);
  });

  test("calls that cannot be read are told as such, never left out", async () => {
    const s = await setup(HOUR);
    await s.run();
    // A batch as solady reads it, with the calls' own bounds broken: viem refuses it.
    const good = s.data([limits(200)]);
    const p = await s.propose(good);
    const port: TimelockChain = {
      ...s.port,
      proposed: async (a, b) => {
        const page = await s.port.proposed(a, b);
        return { ...page, proposals: page.proposals.map((x) => ({ ...x, calls: null })) };
      },
    };
    await s.run(port);
    const row = await s.row(`timelockProposed:${p.id}:${p.ready}`);
    expect(row?.msg).toEndWith(
      "ITS CALLS CANNOT BE READ. Decode them by hand before the time is up.",
    );
  });

  test("on chain 4663: no delay after the setup is critical; a short one is a warning from the day after its deadline, or without one", async () => {
    const day = (ts: number) => new Date(ts * 1_000).toISOString().slice(0, 10);
    const today = day(await now());
    const s = await setup(0, { chainId: 4663, finalDelayBy: today });
    await s.run();
    expect(await s.open()).toEqual([]); // the setup has not run yet
    const wrong = s.data([limits(200)]);
    await s.propose(wrong);
    await s.execute(wrong);
    await s.run();
    expect(await s.open()).toEqual(["timelockNoDelay critical"]);
    const right = s.data([s.setDelay(HOUR)]);
    await s.propose(right);
    await s.execute(right);
    await s.run();
    expect(await s.open()).toEqual([]);
    await later(30 * HOUR);
    await s.run();
    expect(await s.open()).toEqual(["timelockDelayShort warn"]);
    expect((await s.row("timelockDelayShort"))?.msg).toBe(
      `The timelock's delay is 1 h; the final one of 48 h was due by ${today}.`,
    );
    const final = s.data([s.setDelay(48 * HOUR)]);
    await s.propose(final, HOUR);
    await later(HOUR);
    await s.execute(final);
    await s.run();
    expect(await s.open()).toEqual([]);

    const unset = await setup(HOUR, { chainId: 4663 });
    await unset.run();
    expect(await unset.open()).toEqual(["timelockDelayShort warn"]);
    expect((await unset.row("timelockDelayShort"))?.msg).toBe(
      "The timelock's delay is 1 h, and TIMELOCK_FINAL_DELAY_BY does not say until when that is meant to be.",
    );
    // Not on a local chain, whose timelock never has a delay.
    const local = await setup(0);
    const data = local.data([limits(200)]);
    await local.propose(data);
    await local.execute(data);
    await local.run();
    await local.run();
    expect(await local.open()).toEqual([]);
  });

  test("a node that lags hides nothing: a proposal it did not show is found by the next run", async () => {
    const s = await setup(HOUR);
    await s.run();
    const p = await s.propose(s.data([limits(200)]));
    const lagging: TimelockChain = {
      ...s.port,
      proposed: async (_, to) => ({ to, proposals: [] }),
    };
    await s.run(lagging);
    expect(await s.open()).toEqual([]);
    await chain.test.mine({ blocks: 50 });
    await s.run();
    expect(await s.open()).toEqual([`timelockProposed:${p.id}:${p.ready} critical`]);
  });

  test("a state that cannot be read keeps the alert and fails the run; the proposal is told before it", async () => {
    const s = await setup(HOUR);
    await s.run();
    const p = await s.propose(s.data([limits(200)]));
    const broken: TimelockChain = {
      ...s.port,
      state: async () => {
        throw new Error("header not found");
      },
    };
    const open = [`timelockProposed:${p.id}:${p.ready} critical`];
    const beats: string[] = [];
    s.ix.beat = (part) => beats.push(part);
    for (let i = 0; i < 2; i++) {
      await expect(s.run(broken)).rejects.toThrow("header not found");
      expect(await s.open()).toEqual(open);
    }
    expect(s.posts).toHaveLength(1);
    expect(beats).toEqual([]); // no sign of life from a watch that cannot see
    await s.run();
    expect(await s.open()).toEqual(open);
    expect(beats).toEqual(["timelock"]);
  });

  test("it reads on from where it was, a page at a time, and keeps no more than it needs", async () => {
    const s = await setup(HOUR);
    const asked: [number, number][] = [];
    const paged: TimelockChain = {
      ...s.port,
      proposed: async (from, to) => {
        const end = from + 999n < to ? from + 999n : to;
        asked.push([Number(from), Number(end)]);
        return { ...(await s.port.proposed(from, end)), to: end };
      },
    };
    const start = Number(s.ix.cfg.startBlock);
    const p = await s.propose(s.data([limits(200)]));
    await s.cancel(p.id);
    await chain.test.mine({ blocks: Number(OVERLAP) + 2_500 });
    const head = Number(await chain.client.getBlockNumber({ cacheTime: 0 }));
    await s.run(paged);
    expect(asked[0]).toEqual([start, start + 999]);
    expect(asked.at(-1)?.[1]).toBe(head);
    asked.length = 0;
    await s.run(paged);
    expect(asked[0]?.[0]).toBe(head + 1 - Number(OVERLAP));
    expect(await getState<{ proposals: unknown[] }>(s.t.sql, STATE)).toMatchObject({
      scanned: head,
      proposals: [],
    });
  });

  // With a position far above the head the watch read no blocks, raised nothing and completed its
  // runs. The API can no longer write it; whatever else moves it is now heard.
  test("a stored position above the chain's head is refused: a critical alert, and the watch starts again", async () => {
    const s = await setup(HOUR);
    await s.run();
    const p = await s.propose(s.data([limits(200)]));
    const good = await getState<Record<string, unknown>>(s.t.sql, STATE);
    for (const scanned of [1e15, 1.5, "7", null]) {
      await s.t.sql`delete from alerts`;
      await setState(s.t.sql, STATE, { ...good, scanned });
      await s.run();
      const open = await s.open();
      expect(open).toContain("timelockWatchReset critical");
      expect(open).toContain(`timelockProposed:${p.id}:${p.ready} critical`);
      await s.run();
      expect(await s.open()).toEqual([`timelockProposed:${p.id}:${p.ready} critical`]);
      const head = Number(await chain.client.getBlockNumber({ cacheTime: 0 }));
      expect(await getState(s.t.sql, STATE)).toMatchObject({ scanned: head, caughtUp: true });
    }
    expect(s.posts.filter((x) => x.code === "timelockWatchReset").length).toBeGreaterThan(0);
  });

  test("a node that is a little behind the position is no reason to start again", async () => {
    const s = await setup(HOUR);
    await s.run();
    const head = Number(await chain.client.getBlockNumber({ cacheTime: 0 }));
    const good = await getState<Record<string, unknown>>(s.t.sql, STATE);
    await setState(s.t.sql, STATE, { ...good, scanned: head + 500 });
    const p = await s.propose(s.data([limits(200)]));
    await s.run();
    expect(await s.open()).toEqual([`timelockProposed:${p.id}:${p.ready} critical`]);
  });

  test("a proposal that an earlier build stored is still told, as alarming", async () => {
    const s = await setup(HOUR);
    const p = await s.propose(s.data([limits(200)]));
    await s.run();
    const seen = await getState<{ proposals: { calls: { text: string }[] }[] }>(s.t.sql, STATE);
    const proposals = seen?.proposals.map((x) => ({ ...x, calls: x.calls.map((c) => c.text) }));
    await setState(s.t.sql, STATE, { ...seen, proposals });
    await s.t.sql`delete from alerts`;
    await s.run();
    expect((await s.row(`timelockProposed:${p.id}:${p.ready}`))?.msg).toContain("Pool limits: ");
  });
});
