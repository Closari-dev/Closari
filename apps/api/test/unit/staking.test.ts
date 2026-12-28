// On mainnet the factory names a staking address at which no contract stands until $CLSR exists.
import { describe, expect, test } from "bun:test";
import { chain } from "@closari/core";
import type { ServiceContracts } from "@closari/service";
import { type Address, ContractFunctionZeroDataError, type PublicClient } from "viem";
import { rpcChain, tierOf } from "../../src/chain.ts";
import { HEAD_MS, Pace, SharedReads } from "../../src/reads.ts";

const a = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const WHO = a(0xe1);
const contracts = { pool: a(3), staking: a(7), clsr: null } as unknown as ServiceContracts;
const E18 = 10n ** 18n;

function chainOf() {
  const state = { block: 10n, code: false, down: false, codeReads: 0, stakingReads: 0 };
  const client = {
    getBlock: async () => ({ number: state.block, timestamp: 1_000n }),
    getCode: async ({ address }: { address: Address }) => {
      expect(address).toBe(contracts.staking);
      state.codeReads++;
      if (state.down) throw new Error("no answer");
      return state.code ? "0x60" : undefined;
    },
    readContract: async (q: { address: Address; functionName: string }) => {
      if (q.address !== contracts.staking) return 5n;
      state.stakingReads++;
      if (!state.code) throw new ContractFunctionZeroDataError({ functionName: q.functionName });
      const answers: Record<string, unknown> = {
        matureOf: 1_000n * E18,
        pendingOf: [7n, 900n],
        discountBps: 1_000,
        tiers: [1_000n * E18, 10_000n * E18, 100_000n * E18],
      };
      return answers[q.functionName];
    },
  } as unknown as PublicClient;
  return { state, chain: rpcChain(client, contracts) };
}
const nextHead = () => Bun.sleep(HEAD_MS + 20);

describe("the API and a staking contract that comes later", () => {
  test("before it: a stake of zero, no discount, tiers of zeros, and nothing is asked of the empty address", async () => {
    const { state, chain } = chainOf();
    expect(await chain.account(WHO)).toEqual({
      lpBalance: 5n,
      owedWithdrawal: 5n,
      matureOf: 0n,
      pendingAmount: 0n,
      pendingSince: 0,
      discountBps: 0,
    });
    expect(await chain.tiers()).toEqual([0n, 0n, 0n]);
    expect(await chain.discountBps(WHO, 10n)).toBe(0);
    expect(tierOf(0n, await chain.tiers())).toBe(0);
    // Every reader of one block shares one look at the address.
    expect([state.codeReads, state.stakingReads]).toEqual([1, 0]);
  });

  test("the block in which it appears changes the answers, without a restart, and it is never looked for again", async () => {
    const { state, chain } = chainOf();
    expect((await chain.account(WHO)).matureOf).toBe(0n);
    Object.assign(state, { code: true, block: 11n });
    await nextHead();
    expect(await chain.account(WHO)).toMatchObject({
      matureOf: 1_000n * E18,
      pendingAmount: 7n,
      pendingSince: 900,
      discountBps: 1_000,
    });
    expect(tierOf(1_000n * E18, await chain.tiers())).toBe(1);
    Object.assign(state, { block: 12n });
    await nextHead();
    await chain.tiers();
    expect(state.codeReads).toBe(2);
  });

  test("a failed look is an error, not a stake of zero, and the next one asks again", async () => {
    const { state, chain } = chainOf();
    state.down = true;
    await expect(chain.account(WHO)).rejects.toThrow("no answer");
    await expect(chain.tiers()).rejects.toThrow("no answer");
    state.down = false;
    expect(await chain.tiers()).toEqual([0n, 0n, 0n]);
  });

  test("the looks count against the pace of the shared reads", async () => {
    let turns = 0;
    const pace = new Pace(1_000);
    const turn = pace.turn.bind(pace);
    pace.turn = () => {
      turns++;
      return turn();
    };
    const client = { getCode: async () => undefined } as unknown as PublicClient;
    const reads = new SharedReads(client, pace);
    await Promise.all([1, 2, 3].map(() => reads.hasStaking(a(7), 5n)));
    expect(turns).toBe(1);
    await reads.hasStaking(a(7), 6n);
    expect(turns).toBe(2);
  });
});

test("a contract that is not ours at Base's reserved address gives nobody a stake", async () => {
  const client = {
    getBlock: async () => ({ number: 10n, timestamp: 1_000n }),
    getCode: async () => "0x6001",
    readContract: async (q: { address: Address }) => {
      if (q.address === chain.STAKING.address) throw new Error("it was asked");
      return 5n;
    },
  } as unknown as PublicClient;
  const api = rpcChain(client, { ...contracts, staking: chain.STAKING.address });
  expect(await api.account(WHO)).toMatchObject({ matureOf: 0n, discountBps: 0 });
  expect(await api.tiers()).toEqual([0n, 0n, 0n]);
});
