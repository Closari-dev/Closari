import {
  type Address,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { marketFactoryAbi, settlementOracleAbi } from "./abis.ts";
import type { KeeperConfig } from "./config.ts";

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
export async function connect(
  cfg: Pick<KeeperConfig, "rpcUrl" | "rpcUrl2" | "privateKey" | "rpcBatchSize">,
): Promise<Clients> {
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
