import { alertStore, CHANNEL, openListener, type Sql } from "@closari/db";
import { CONTRACTS, SCENARIO as S } from "@closari/indexer/testing";
import { AlertBook, createAlerts } from "@closari/service";
import type { Address } from "viem";
import type { ApiChain } from "../src/chain.ts";
import { loadApiConfig } from "../src/config.ts";
import { type ApiDeps, metaFn } from "../src/deps.ts";

export const NOW = S.close + 3_600;

export function stubChain(over: Partial<ApiChain> = {}): ApiChain {
  return {
    head: async () => ({ number: BigInt(S.lastBlock), timestamp: NOW }),
    marketLive: async () => ({
      block: BigInt(S.lastBlock),
      state: 1,
      pricesWad: [1n, 10n ** 18n - 1n],
    }),
    claimable: async (m: Address, a: Address) => (m === S.m2 && a === S.bob ? 2_000_000n : 0n),
    pool: async () => ({
      block: 40n,
      freeCash: 290_000_000_000n,
      reserved: 4_000_000_000n,
      navInstant: 300_000_000_000n,
      navDeposit: 301_000_000_000n,
      totalSupply: 300_000_000_000n,
      queuedShares: 0n,
      queueHead: 1n,
      queueTail: 1n,
      queuedAssetsEstimate: 0n,
      owedTotal: 0n,
      depositCap: 310_000_000_000n,
      minRequest: 10_000_000n,
      reservedCapBps: 5_000,
      exitFeeCapBps: 100,
      freezeFrom: null,
      limits: { maxBudgetBps: 75, maxReservedBps: 4_000, exitFeeBps: 25 },
    }),
    account: async () => ({
      lpBalance: 10_000_000_000n,
      owedWithdrawal: 0n,
      matureOf: 1_000n * 10n ** 18n,
      pendingAmount: 0n,
      pendingSince: 0,
      discountBps: 3_000,
    }),
    discountBps: async () => 3_000,
    minDelay: async () => 3_600,
    depositor: async () => S.funder,
    tiers: async () => [1_000n * 10n ** 18n, 10_000n * 10n ** 18n, 100_000n * 10n ** 18n],
    ...over,
  };
}

/** A test that starts a stream hub passes the URL of its database in `env`: the hub listens on its own connection. */
export function testDeps(
  sql: Sql,
  over: Partial<ApiDeps> = {},
  env: Record<string, string> = {},
): ApiDeps {
  const cfg = loadApiConfig({
    DATABASE_URL: "postgres://unused@127.0.0.1:1/unused",
    RPC_URL: "unused",
    FACTORY_ADDRESS: CONTRACTS.factory,
    ...env,
  });
  const chain = over.chain ?? stubChain();
  const log = () => {};
  return {
    cfg,
    sql,
    listen: (on) => openListener(cfg.databaseUrl, CHANNEL, on),
    chainId: 31337,
    contracts: CONTRACTS,
    chain,
    log,
    alerts: new AlertBook(createAlerts({ log }), alertStore(sql, "api_alerts"), "api", log),
    guards: [],
    meta: metaFn(sql, chain, 31337),
    now: () => NOW,
    build: "test",
    services: {},
    stop: () => {},
    ...over,
  };
}

type Fetcher = { fetch(r: Request, env: { peer: string }): Response | Promise<Response> };

/** A request through the app as if from `peer`. */
export const call = async (
  app: Fetcher,
  path: string,
  init: RequestInit = {},
  peer = "127.0.0.1",
): Promise<Response> => app.fetch(new Request(`http://api.test${path}`, init), { peer });

export const trpcGet = (app: Fetcher, name: string, input: unknown) =>
  call(app, `/trpc/${name}?input=${encodeURIComponent(JSON.stringify(input))}`);
export const trpcPost = (app: Fetcher, name: string, input: unknown) =>
  call(app, `/trpc/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
