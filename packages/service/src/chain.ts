import {
  clsrStakingAbi,
  housePoolAbi,
  isOurStaking,
  lMSRMarketAbi,
  marketFactoryAbi,
} from "@closari/core";
import {
  type Address,
  createPublicClient,
  defineChain,
  type Hex,
  http,
  type PrivateKeyAccount,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ServiceConfigError } from "./env.ts";
import { LAST_LIMIT_TRIES, rpcHttp } from "./rpc.ts";
import { type RpcName, type TwoRpcs, twoRpcs } from "./two-rpcs.ts";

export type Contracts = {
  factory: Address;
  calendar: Address;
  allowList: Address;
  pool: Address;
  oracle: Address;
  router: Address;
};

export type Clients = {
  /** Every read and send. With two RPCs it asks the second one whatever the primary fails to answer. */
  client: PublicClient;
  account: PrivateKeyAccount;
  /** Only when there are two. */
  pair?: Pick<TwoRpcs, "avoid" | "proven"> & {
    /** Each RPC on its own, to compare them. */
    primary: PublicClient;
    secondary: PublicClient;
  };
  chainId: number;
};

/** The keeper's clients. Requests go through viem's batched JSON-RPC transport (anvil has no Multicall3). Two RPCs must
 *  serve the same chain; one that does not answer now is no reason to refuse. */
export async function connect(
  cfg: ConnectConfig,
  opts: { headTimeoutMs?: number } = {},
): Promise<Clients> {
  const batched = (url: string, retryCount: number, limitTries?: number) =>
    rpcHttp(url, { batchSize: cfg.rpcBatchSize, retryCount, limitTries });
  // Only when both have failed is there another round.
  const two = cfg.rpcUrl2
    ? twoRpcs(
        { primary: batched(cfg.rpcUrl, 0), secondary: batched(cfg.rpcUrl2, 0, LAST_LIMIT_TRIES) },
        { transactions: cfg.txRpc },
      )
    : undefined;
  const transport = two?.transport ?? batched(cfg.rpcUrl, 2, LAST_LIMIT_TRIES);
  // One short try: these answer whether an RPC is there now, once a tick.
  const alone = (url: string) =>
    createPublicClient({
      transport: http(url, { batch: true, retryCount: 0, timeout: opts.headTimeoutMs ?? 3_000 }),
    }) as PublicClient;
  const pair =
    two && cfg.rpcUrl2
      ? {
          primary: alone(cfg.rpcUrl),
          secondary: alone(cfg.rpcUrl2),
          avoid: two.avoid,
          proven: two.proven,
        }
      : undefined;
  let known: number | undefined;
  if (two && pair) {
    const [a, b] = await Promise.all(
      [pair.primary, pair.secondary].map((c) => c.getChainId().catch(() => undefined)),
    );
    if (a !== undefined && b !== undefined && a !== b)
      throw new ServiceConfigError("keeper", [`the two RPCs serve different chains (${a}, ${b})`]);
    known = a ?? b;
    two.proven("primary", a !== undefined);
    two.proven("secondary", b !== undefined);
  }
  const chainId = known ?? (await createPublicClient({ transport }).getChainId());
  two?.serves(chainId);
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
  /** Which RPC is asked before the other for nonces, sends and receipts. */
  txRpc?: RpcName;
};

export type ReadClients = {
  client: PublicClient;
  client2?: PublicClient;
  alone?: PublicClient;
  chainId: number;
};

/** Read-only clients for the indexer and the API: the same batched transport as `connect`, no wallet. With two RPCs `client`
 *  asks the second one whatever the primary does not answer: when it is silent or refuses, and for state that it has forgotten.
 *  `alone` is the primary and `client2` the second one, each by itself. */
export async function connectRead(cfg: {
  rpcUrl: string;
  rpcUrl2?: string;
  rpcBatchSize: number;
  /** Fail at once when the RPC takes no more requests: the API answers visitors, and has a pace of its own. */
  impatient?: boolean;
}): Promise<ReadClients> {
  const of = (url: string, retryCount: number, limitTries?: number) =>
    rpcHttp(url, {
      batchSize: cfg.rpcBatchSize,
      retryCount,
      impatient: cfg.impatient,
      limitTries,
    });
  const two = cfg.rpcUrl2
    ? twoRpcs({ primary: of(cfg.rpcUrl, 0), secondary: of(cfg.rpcUrl2, 0, LAST_LIMIT_TRIES) })
    : undefined;
  const one = (url: string) => createPublicClient({ transport: of(url, 1) }) as PublicClient;
  const alone = cfg.rpcUrl2 ? one(cfg.rpcUrl) : undefined;
  const second = cfg.rpcUrl2 ? one(cfg.rpcUrl2) : undefined;
  // One of the two is enough to start. Both have to be of the same chain.
  const ids = await Promise.all(
    [alone, second].map((c) => c?.getChainId().catch(() => undefined) ?? undefined),
  );
  if (ids[0] !== undefined && ids[1] !== undefined && ids[0] !== ids[1])
    throw new ServiceConfigError("rpc", [
      `the two RPCs serve different chains (${ids[0]}, ${ids[1]})`,
    ]);
  const transport = two?.transport ?? of(cfg.rpcUrl, 2, LAST_LIMIT_TRIES);
  const chainId = ids[0] ?? ids[1] ?? (await createPublicClient({ transport }).getChainId());
  two?.serves(chainId);
  two?.proven("primary", ids[0] !== undefined);
  two?.proven("secondary", ids[1] !== undefined);
  const chain = defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 }) as PublicClient;
  return { client, client2: second, alone, chainId };
}

export type ServiceContracts = Contracts & {
  /** Fixed in the factory from its deployment on. On mainnet nothing stands there until $CLSR exists. */
  staking: Address;
  usdg: Address;
  /** The staked token; null exactly while our contract is not at `staking`. */
  clsr: Address | null;
};

/** Whether a contract stands at the address. A failed read throws: it is never an answer. */
export async function hasCode(
  client: Pick<PublicClient, "getCode">,
  address: Address,
  blockNumber?: bigint,
): Promise<boolean> {
  const code = await client.getCode({ address, blockNumber });
  return code !== undefined && code !== "0x";
}

/** What stands at the staking address: nothing yet, our contract, or one that somebody else has put there. */
export async function stakingStatus(
  client: Pick<PublicClient, "getCode">,
  address: Address,
  blockNumber?: bigint,
): Promise<"none" | "ours" | "strange"> {
  const code = await client.getCode({ address, blockNumber });
  if (code === undefined || code === "0x") return "none";
  return isOurStaking(address, code) ? "ours" : "strange";
}

/** `discoverContracts` plus staking (from the factory), USDC (from the pool) and CLSR (from staking, once it is deployed).
 *  CLSR is null while the address is empty or has a contract that is not ours. Ours has to answer: anything else is an error. */
export async function discoverAll(
  client: PublicClient,
  factory: Address,
): Promise<ServiceContracts> {
  const base = await discoverContracts(client, factory);
  const [staking, usdg] = await Promise.all([
    client.readContract({ address: factory, abi: marketFactoryAbi, functionName: "staking" }),
    client.readContract({ address: base.pool, abi: housePoolAbi, functionName: "USDG" }),
  ]);
  const clsr =
    (await stakingStatus(client, staking)) === "ours"
      ? await client.readContract({ address: staking, abi: clsrStakingAbi, functionName: "token" })
      : null;
  return { ...base, staking, usdg, clsr };
}

/** Permit2 is a market immutable shared by every clone, so the first market seen gives it. */
export async function readPermit2(client: PublicClient, market: Address): Promise<Address> {
  return client.readContract({ address: market, abi: lMSRMarketAbi, functionName: "PERMIT2" });
}
