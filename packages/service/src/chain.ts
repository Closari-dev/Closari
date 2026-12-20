import {
  clsrStakingAbi,
  housePoolAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
} from "@closari/core";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export type Contracts = {
  factory: Address;
  calendar: Address;
  allowList: Address;
  pool: Address;
  oracle: Address;
  router: Address;
  pyth: Address;
};

export type Clients = {
  client: PublicClient;
  wallet: WalletClient;
  account: PrivateKeyAccount;
  client2?: PublicClient;
  chainId: number;
};

/** Reads go through viem's batched JSON-RPC transport (anvil has no Multicall3). */
export async function connect(cfg: ConnectConfig): Promise<Clients> {
  const transport = http(cfg.rpcUrl, { batch: { batchSize: cfg.rpcBatchSize }, retryCount: 2 });
  const chainId = await createPublicClient({ transport }).getChainId();
  const chain = defineChain({
    id: chainId,
    name: `chain-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
  const account = privateKeyToAccount(cfg.privateKey);
  const client = createPublicClient({ chain, transport, pollingInterval: 1_000 }) as PublicClient;
  const wallet = createWalletClient({
    chain,
    transport: http(cfg.rpcUrl),
    account,
  }) as WalletClient;
  const client2 = cfg.rpcUrl2
    ? (createPublicClient({ transport: http(cfg.rpcUrl2) }) as PublicClient)
    : undefined;
  return { client, wallet, account, client2, chainId };
}

/** Everything is found from the factory: it holds the calendar, allow-list, pool, oracle and router; the oracle holds
 *  Pyth (on anvil, the MockPythUnique forwarder). */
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
  const pyth = await client.readContract({
    address: oracle,
    abi: settlementOracleAbi,
    functionName: "pyth",
  });
  return { factory, calendar, allowList, pool, oracle, router, pyth };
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
