// Somebody who is not the team puts money into the pool and takes it out again: what the API builds is sent as it is, and the
// chain, the tables and the API's answers agree.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { housePoolAbi, marketFactoryAbi } from "@closari/core";
import { noPg } from "@closari/db/testing";
import { acct } from "@closari/keeper/anvil";
import { revertName } from "@closari/service";
import { type Account, type Address, createWalletClient, type Hex, http } from "viem";
import { foundry } from "viem/chains";
import { type Stack, startStack } from "../stack.ts";
import { call } from "../support.ts";

const PORT = Number(process.env.API_TRADE_TEST_RPC_PORT ?? 18602);
const USDG = 1_000_000n;
const STRANGER = acct(9);
const GUARDIAN = acct(2);
type Tx = { to: Address; data: Hex };
let ipSeq = 0;

describe.skipIf(noPg())("a stranger's money in the pool", () => {
  let s: Stack;
  let timelock: Address;
  beforeAll(async () => {
    s = await startStack(PORT);
    timelock = await s.chain.client.readContract({
      address: s.factory,
      abi: marketFactoryAbi,
      functionName: "timelock",
    });
    await s.chain.test.impersonateAccount({ address: timelock });
    await s.chain.test.setBalance({ address: timelock, value: 10n ** 18n });
  }, 900_000);
  afterAll(async () => {
    await s?.stop();
  });

  const request = async (path: string, body?: unknown) => {
    const r = await call(s.app, path, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
      headers: { "content-type": "application/json", "x-real-ip": `10.202.0.${ipSeq++}` },
    });
    const json = (await r.json()) as {
      data: Record<string, unknown>;
      error?: { code: string; details?: Record<string, unknown> };
    };
    return { ...json, status: r.status };
  };
  const send = async (account: Account | Address, tx: Tx) => {
    const w = createWalletClient({ account, chain: foundry, transport: http(s.chain.rpc) });
    const hash = await w.sendTransaction({ to: tx.to, data: tx.data, gas: 3_000_000n });
    const r = await s.chain.client.waitForTransactionReceipt({ hash });
    // The API's head is shared for half a second.
    await Bun.sleep(600);
    await s.ix.tick();
    return r.status;
  };
  const write = async (
    account: Account | Address,
    functionName: "setDepositCap" | "closeDeposits",
    args: readonly bigint[] = [],
  ) => {
    const w = createWalletClient({ account, chain: foundry, transport: http(s.chain.rpc) });
    const hash = await w.writeContract({
      address: s.c.pool,
      abi: housePoolAbi,
      functionName,
      args,
    } as never);
    await s.chain.client.waitForTransactionReceipt({ hash });
    await Bun.sleep(600);
    await s.ix.tick();
  };
  const shares = () =>
    s.chain.client.readContract({
      address: s.c.pool,
      abi: housePoolAbi,
      functionName: "balanceOf",
      args: [STRANGER.address],
    });
  const lp = async () =>
    (await request(`/v1/accounts/${STRANGER.address}`)).data.lp as Record<string, unknown>;
  const deposits = async () =>
    (await request("/v1/pool")).data.deposits as Record<string, string | null>;
  const deposit = (assets: bigint) => ({
    kind: "deposit",
    from: STRANGER.address,
    assets: assets.toString(),
  });
  const why = (assets: bigint) =>
    s.chain.client
      .simulateContract({
        address: s.c.pool,
        abi: housePoolAbi,
        functionName: "deposit",
        args: [assets, STRANGER.address, 0n],
        account: STRANGER.address,
      })
      .then(
        () => null,
        (e: unknown) => revertName(e),
      );
  let room: bigint;

  test("closed, then opened by the timelock: the API's room is the contract's", async () => {
    await write(timelock, "setDepositCap", [0n]);
    expect(await deposits()).toMatchObject({ status: "closed", cap: "0", room: "0" });
    expect((await request("/v1/pool/build", deposit(100n * USDG))).error?.code).toBe(
      "DEPOSITS_CLOSED",
    );
    const nav = await s.chain.client.readContract({
      address: s.c.pool,
      abi: housePoolAbi,
      functionName: "navDeposit",
    });
    await write(timelock, "setDepositCap", [nav + 1_000n * USDG]);
    const d = await deposits();
    expect(d).toMatchObject({ status: "open", room: (1_000n * USDG).toString() });
    room = BigInt(d.room as string);
    // One unit more is refused by both, before anything is signed.
    expect((await request("/v1/pool/build", deposit(room + 1n))).error).toMatchObject({
      code: "DEPOSIT_CAP_REACHED",
      details: { room: room.toString() },
    });
    expect(await why(room + 1n)).toBe("DepositCapReached");
  });

  test("what is built is sent as it is: the approval, then the deposit, for the shares that were named", async () => {
    const { data: b } = await request("/v1/pool/build", deposit(100n * USDG));
    expect((b.approve as { amount: string }).amount).toBe((100n * USDG).toString());
    expect(await send(STRANGER, b.approve as Tx)).toBe("success");
    expect(await send(STRANGER, b.call as Tx)).toBe("success");
    const held = await shares();
    expect(held).toBe(BigInt(b.expectedShares as string));
    expect(held).toBeGreaterThanOrEqual(BigInt(b.minShares as string));
    const a = await lp();
    expect(a).toMatchObject({
      balance: held.toString(),
      deposited: (100n * USDG).toString(),
      withdrawn: "0",
      transferred: false,
    });
    // What the build said about the value right after it, to a unit of rounding.
    const off = BigInt(a.valueAtNavInstant as string) - BigInt(b.worthAfter as string);
    expect(off >= -1n && off <= 1n).toBe(true);
    expect((await deposits()).room).toBe((room - 100n * USDG).toString());
  });

  test("the way out: at once for any amount, through the queue from the contract's minimum on", async () => {
    const small = { kind: "requestWithdraw", owner: STRANGER.address, shares: "9000000" };
    expect((await request("/v1/pool/build", small)).error).toMatchObject({
      code: "WITHDRAW_REQUEST_TOO_SMALL",
      details: { min: (10n * USDG).toString() },
    });
    const instant = { ...small, kind: "withdrawInstant" };
    const { data: x } = await request("/v1/pool/build", instant);
    expect(await send(STRANGER, x.call as Tx)).toBe("success");
    const queued = { ...small, shares: (40n * USDG).toString() };
    const { data: q } = await request("/v1/pool/build", queued);
    expect(await send(STRANGER, q.call as Tx)).toBe("success");
    const a = await lp();
    expect(a).toMatchObject({
      balance: (await shares()).toString(),
      withdrawn: x.expectedAssets,
      transferred: false,
    });
    expect(Number(a.queuedValue)).toBeGreaterThan(39_000_000);
    // Nothing was won or lost by the markets: what is missing is the exit fee and the roundings.
    expect(Number(a.result)).toBeLessThan(0);
    expect(Number(a.result)).toBeGreaterThan(-100_000);
  });

  test("the guardian closes: the API says so and the exits stay", async () => {
    await write(GUARDIAN, "closeDeposits");
    expect(await deposits()).toMatchObject({ status: "closed", cap: "0" });
    expect(await why(5n * USDG)).toBe("NotDepositor");
    const exit = { kind: "withdrawInstant", owner: STRANGER.address, shares: "1000000" };
    const { data: x } = await request("/v1/pool/build", exit);
    expect(await send(STRANGER, x.call as Tx)).toBe("success");
    const caps = await s.t.sql`
      select args->>'cap' as cap from config_events where kind = 'DepositCapSet' order by block desc limit 2`;
    expect(caps.map((c) => c.cap === "0")).toEqual([true, false]);
  });
});
