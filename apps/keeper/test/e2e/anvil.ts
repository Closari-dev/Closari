import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stockTokenAllowListAbi } from "@closari/core";
import {
  type Address,
  createPublicClient,
  createTestClient,
  getAbiItem,
  type Hex,
  http,
  type PublicClient,
  type TestClient,
  toHex,
} from "viem";
import { type HDAccount, mnemonicToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { mockProxyAbi } from "../../src/abis.ts";

/** anvil's public test mnemonic and its account 0 key (already in README.md). Test-only, never real funds. */
export const MNEMONIC = "test test test test test test test test test test test junk";
export const DEPLOYER_PK =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
const CONTRACTS = join(import.meta.dir, "..", "..", "..", "..", "contracts");

export const acct = (i: number): HDAccount => mnemonicToAccount(MNEMONIC, { addressIndex: i });
export const keyOf = (i: number): Hex => toHex(acct(i).getHdKey().privateKey as Uint8Array);

export type Chain = {
  rpc: string;
  client: PublicClient;
  test: TestClient;
  /** Mines one block at exactly `ts` (must be later than the latest block). */
  at(ts: number): Promise<void>;
  stop(): Promise<void>;
};

/** Whether anybody listens on a local port. */
const taken = (port: number): Promise<boolean> =>
  Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then(
    (s) => {
      s.end();
      return true;
    },
    () => false,
  );

/** `more`: further options of anvil, such as the price of gas. */
export async function startAnvil(
  port: number,
  genesisTs: number,
  more: string[] = [],
): Promise<Chain> {
  // An anvil left over from another run answers just as well, with its own time and contracts.
  if (await taken(port)) throw new Error(`port ${port} is taken: another chain would answer there`);
  const proc = Bun.spawn(
    [
      "anvil",
      "--port",
      String(port),
      "--timestamp",
      String(genesisTs),
      "--gas-limit",
      "60000000",
      "--silent",
      ...more,
    ],
    { stdout: "ignore", stderr: "inherit" },
  );
  const rpc = `http://127.0.0.1:${port}`;
  // viem waits a full polling interval (4 s by default) for every receipt; anvil mines instantly.
  const client = createPublicClient({
    chain: foundry,
    transport: http(rpc),
    pollingInterval: 50,
  }) as PublicClient;
  const test = createTestClient({
    chain: foundry,
    mode: "anvil",
    transport: http(rpc),
  }) as TestClient;
  for (let i = 0; ; i++) {
    if (proc.exitCode !== null) throw new Error(`anvil ended with code ${proc.exitCode}`);
    try {
      await client.getChainId();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
  const at = async (ts: number) => {
    const latest = Number((await client.getBlock()).timestamp);
    if (ts <= latest) throw new Error(`at(${ts}) is not after the latest block (${latest})`);
    await test.setNextBlockTimestamp({ timestamp: BigInt(ts) });
    await test.mine({ blocks: 1 });
  };
  return {
    rpc,
    client,
    test,
    at,
    stop: async () => {
      proc.kill();
      await proc.exited;
    },
  };
}

/** Runs contracts/script/DeployLocal.s.sol against the node and returns the factory address. `env` adds settings such as
 *  CLOSARI_LOCAL_PRICE8_<T>. */
export async function deployLocal(
  rpc: string,
  tickers: string[],
  env: Record<string, string> = {},
): Promise<Address> {
  const p = Bun.spawn(
    [
      "forge",
      "script",
      "script/DeployLocal.s.sol",
      "--rpc-url",
      rpc,
      "--broadcast",
      "--sender",
      acct(0).address,
      "--private-key",
      DEPLOYER_PK,
    ],
    {
      cwd: CONTRACTS,
      env: {
        ...process.env,
        CLOSARI_LOCAL_DEPLOY: "true",
        CLOSARI_LOCAL_TOKENS: tickers.join(","),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = await new Response(p.stdout).text();
  const err = await new Response(p.stderr).text();
  if ((await p.exited) !== 0) throw new Error(`DeployLocal failed\n${out}\n${err}`);
  const m = out.match(/factory\s+(0x[0-9a-fA-F]{40})/);
  if (!m?.[1]) throw new Error(`no factory address in DeployLocal output\n${out}`);
  return m[1] as Address;
}

/** Canonical Permit2 (same address on every chain); plain anvil has no code there (M5a spec D52). */
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address;

/** Places Permit2's runtime code from the committed 8453 fixture. */
export async function placePermit2(test: TestClient): Promise<void> {
  const code = readFileSync(
    join(CONTRACTS, "test", "fixtures", "permit2.runtime.hex"),
    "utf8",
  ).trim();
  await test.setCode({
    address: PERMIT2,
    bytecode: (code.startsWith("0x") ? code : `0x${code}`) as Hex,
  });
}

/** Local feeds are MockProxy instances named "RH<T> / USD" (DeployLocal): ticker → token from the AssetSet logs. */
export async function tickerTokens(
  client: PublicClient,
  allowList: Address,
): Promise<Record<string, Address>> {
  const logs = await client.getLogs({
    address: allowList,
    event: getAbiItem({ abi: stockTokenAllowListAbi, name: "AssetSet" }),
    fromBlock: 0n,
  });
  const out: Record<string, Address> = {};
  for (const l of logs) {
    const feed = l.args.asset?.clFeed;
    if (!feed || !l.args.token) continue;
    const name = await client.readContract({
      address: feed,
      abi: mockProxyAbi,
      functionName: "description",
    });
    const m = /^RH(\w+) \/ USD$/.exec(name);
    if (m?.[1]) out[m[1]] = l.args.token;
  }
  return out;
}

/** The token's Chainlink proxy, from the allow-list. */
export async function feedOf(
  client: PublicClient,
  allowList: Address,
  token: Address,
): Promise<Address> {
  const a = await client.readContract({
    address: allowList,
    abi: stockTokenAllowListAbi,
    functionName: "asset",
    args: [token],
  });
  return a.clFeed;
}
