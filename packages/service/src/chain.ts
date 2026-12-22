import { clsrStakingAbi, housePoolAbi, lMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import {
  type Address,
  BaseError,
  createPublicClient,
  defineChain,
  fallback,
  type Hex,
  HttpRequestError,
  http,
  type PrivateKeyAccount,
  type PublicClient,
  TimeoutError,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ServiceConfigError } from "./env.ts";

export type Contracts = {
  factory: Address;
  calendar: Address;
  allowList: Address;
  pool: Address;
  oracle: Address;
  router: Address;
};

export type RpcName = "primary" | "secondary";
export type Clients = {
  /** Every read and send. With two RPCs it asks the second one whatever the primary fails to answer. */
  client: PublicClient;
  account: PrivateKeyAccount;
  /** Only when there are two. */
  pair?: {
    /** Each RPC on its own, to compare them. */
    primary: PublicClient;
    secondary: PublicClient;
    /** `client` leaves this RPC alone, whatever it would answer, until the next call: a node that stands still answers
     *  everything, about a time that is over. */
    avoid(which: RpcName | null): void;
  };
  chainId: number;
};

/** How long the primary is left alone after it did not answer. */
export const RPC_REST_MS = 30_000;

const unanswered = (e: unknown): boolean =>
  e instanceof BaseError &&
  e.walk(
    (x) => x instanceof TimeoutError || (x instanceof HttpRequestError && x.status !== 413),
  ) !== null;

export type Guarded = { transport: Transport; avoid(on: boolean): void };

/** `transport`, except that its requests fail at once while it is avoided, and for `restMs` after one that it did not
 *  answer (no connection, an HTTP error, a timeout). Behind viem's fallback a primary that hangs then costs one timeout
 *  now and then instead of one for every read. An answer with an error in it is an answer, and so is a refused response
 *  size. */
export function guard(
  transport: Transport,
  restMs = RPC_REST_MS,
  now: () => number = Date.now,
): Guarded {
  let restUntil = 0;
  let avoided = false;
  const guarded = (o: Parameters<Transport>[0]) => {
    const t = transport(o);
    return {
      ...t,
      request: async (...args: Parameters<typeof t.request>) => {
        if (avoided) throw new Error("this RPC is behind the other one");
        if (now() < restUntil) throw new Error("this RPC did not answer a moment ago");
        try {
          return await t.request(...args);
        } catch (e) {
          if (unanswered(e)) restUntil = now() + restMs;
          throw e;
        }
      },
    };
  };
  return {
    transport: guarded as Transport,
    avoid: (on) => {
      avoided = on;
      // Whoever wants it asked knows better than its last failure.
      if (!on) restUntil = 0;
    },
  };
}

/** The keeper's clients. Requests go through viem's batched JSON-RPC transport (anvil has no Multicall3). Two RPCs must
 *  serve the same chain; one that does not answer now is no reason to refuse. */
export async function connect(cfg: ConnectConfig): Promise<Clients> {
  const batched = (url: string, retryCount: number) =>
    http(url, { batch: { batchSize: cfg.rpcBatchSize }, retryCount });
  // With two, the second one is the primary's retry; only when both have failed is there another round.
  // The second one never rests: after a blip of both there would be nobody left to ask.
  const two = cfg.rpcUrl2
    ? { primary: guard(batched(cfg.rpcUrl, 0)), secondary: guard(batched(cfg.rpcUrl2, 0), 0) }
    : undefined;
  const transport = two
    ? fallback([two.primary.transport, two.secondary.transport], { retryCount: 2 })
    : batched(cfg.rpcUrl, 2);
  // One short try: these answer whether an RPC is there now, once a tick.
  const alone = (url: string) =>
    createPublicClient({ transport: http(url, { retryCount: 0, timeout: 3_000 }) }) as PublicClient;
  const pair =
    two && cfg.rpcUrl2
      ? {
          primary: alone(cfg.rpcUrl),
          secondary: alone(cfg.rpcUrl2),
          avoid: (which: RpcName | null) => {
            two.primary.avoid(which === "primary");
            two.secondary.avoid(which === "secondary");
          },
        }
      : undefined;
  if (pair) {
    const [a, b] = await Promise.all(
      [pair.primary, pair.secondary].map((c) => c.getChainId().catch(() => undefined)),
    );
    if (a !== undefined && b !== undefined && a !== b)
      throw new ServiceConfigError("keeper", [`the two RPCs serve different chains (${a}, ${b})`]);
  }
  const chainId = await createPublicClient({ transport }).getChainId();
  const chain = defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 }) as PublicClient;
  return { client, account: privateKeyToAccount(cfg.privateKey), pair, chainId };
}

/** Everything is found from the factory: it holds the calendar, allow-list, pool, oracle and router. */
export async function discoverContracts(
  client: PublicClient,
  factory: Address,
): Promise<Contracts> {
  const f = { address: factory, abi: marketFactoryAbi } as const;
  const [calendar, allowList, pool, oracle, router] = await Promise.all([
    client.readContract({ ...f, functionName: "calendar" }),
    client.readContract({ ...f, functionName: "allowList" }),
    client.readContract({ ...f, functionName: "pool" }),
    client.readContract({ ...f, functionName: "oracle" }),
    client.readContract({ ...f, functionName: "router" }),
  ]);
  return { factory, calendar, allowList, pool, oracle, router };
}

export type ConnectConfig = {
  rpcUrl: string;
  rpcUrl2?: string;
  privateKey: Hex;
  rpcBatchSize: number;
};

export type ReadClients = { client: PublicClient; client2?: PublicClient; chainId: number };

/** Read-only clients for the indexer and the API: the same batched transport as `connect`, no wallet. */
export async function connectRead(cfg: {
  rpcUrl: string;
  rpcUrl2?: string;
  rpcBatchSize: number;
}): Promise<ReadClients> {
  const transport = http(cfg.rpcUrl, { batch: { batchSize: cfg.rpcBatchSize }, retryCount: 2 });
  const chainId = await createPublicClient({ transport }).getChainId();
  const chain = defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 }) as PublicClient;
  const client2 = cfg.rpcUrl2
    ? (createPublicClient({
        chain,
        transport: http(cfg.rpcUrl2, { retryCount: 1 }),
      }) as PublicClient)
    : undefined;
  return { client, client2, chainId };
}

export type ServiceContracts = Contracts & { staking: Address; usdg: Address; clsr: Address };

/** `discoverContracts` plus staking (from the factory), USDG (from the pool) and CLSR (from staking). */
export async function discoverAll(
  client: PublicClient,
  factory: Address,
): Promise<ServiceContracts> {
  const base = await discoverContracts(client, factory);
  const [staking, usdg] = await Promise.all([
    client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "staking" }),
    client.readContract({ address: base.pool, abi: housePoolAbi, functionName: "USDG" }),
  ]);
  const clsr = await client.readContract({
    address: staking,
    abi: clsrStakingAbi,
    functionName: "token",
  });
  return { ...base, staking, usdg, clsr };
}

/** Permit2 is a market immutable shared by every clone, so the first market seen gives it. */
export async function readPermit2(client: PublicClient, market: Address): Promise<Address> {
  return client.readContract({ address: market, abi: lMSRMarketAbi, functionName: "PERMIT2" });
}
