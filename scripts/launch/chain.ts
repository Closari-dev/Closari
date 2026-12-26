// The one chain that these tools deploy to and act on: Base. Until 2026-12-25 it was Robinhood Chain (4663), and nothing was
// deployed there. An old manifest, an old variable or the RPC of the old chain is refused before anything else is looked at.
import { chain } from "@closari/core";
import type { Hex, PublicClient } from "viem";

export const CHAIN_ID = chain.BASE.id;
export const CHAIN_NAME = chain.BASE.name;
export const EXPLORER = chain.BASE.explorerUrl;
/** The variables of the two RPC URLs, as forge's checks and the printed commands have them. */
export const RPC = `RPC_${CHAIN_ID}` as const;
export const SECOND_RPC = `RPC_${CHAIN_ID}_SECOND` as const;

const OLD_CHAIN = 4663;
const OLD = `Robinhood Chain (${OLD_CHAIN})`;
const NOW = `Closari's mainnet is ${CHAIN_NAME} (${CHAIN_ID})`;

/** Why a manifest is one for the old chain; null when it is none. It is asked before the manifest's shape is checked. */
export function oldManifestProblem(json: unknown): string | null {
  const own = (json as { chain?: { id?: unknown; rpcEnv?: unknown; rpcSecondaryEnv?: unknown } })
    ?.chain;
  if (String(own?.id) === String(OLD_CHAIN))
    return `this launch manifest is for ${OLD}. ${NOW}, and nothing is sent to the old chain: make the manifest anew from infra/launch/manifest.example.json`;
  const old = [own?.rpcEnv, own?.rpcSecondaryEnv].find((name) => /4663/.test(String(name)));
  return old === undefined
    ? null
    : `this launch manifest takes an RPC of ${OLD}, from ${/^\w{1,64}$/.test(String(old)) ? old : "a variable of that name"}. ${NOW}: name another variable, such as ${RPC}`;
}

/** Refuses an RPC of another chain than the manifest's, which can only be Base. Every command asks before it does anything. */
export async function checkChain(client: Pick<PublicClient, "getChainId">): Promise<void> {
  const id = await client.getChainId();
  if (id === OLD_CHAIN)
    throw new Error(`the RPC is of ${OLD}. ${NOW}, and nothing is sent to the old chain`);
  if (id !== CHAIN_ID) throw new Error(`the RPC is of chain ${id}, not ${CHAIN_ID}`);
}

/** Base takes no transaction with a larger gas limit, whatever the block has room for. */
export const TRANSACTION_GAS = 16_777_216n;

/** The OP Stack's predeploy that knows the price of posting a transaction's data to Ethereum. */
export const GAS_ORACLE = "0x420000000000000000000000000000000000000F";
const gasOracleAbi = [
  {
    type: "function",
    name: "getL1FeeUpperBound",
    stateMutability: "view",
    inputs: [{ name: "unsignedTxSize", type: "uint256" }],
    outputs: [{ type: "uint256" }],
  },
] as const;
const ENVELOPE = 100n;
/**
 * The most that posting these transactions costs, in wei, on top of their gas; `data` are their inputs. A local node without
 * the predeploy charges nothing.
 */
export async function dataFee(
  client: Pick<PublicClient, "getCode" | "readContract">,
  data: readonly Hex[],
): Promise<bigint> {
  if (((await client.getCode({ address: GAS_ORACLE })) ?? "0x") === "0x") return 0n;
  const fees = await Promise.all(
    data.map((input) =>
      client.readContract({
        ...{ address: GAS_ORACLE, abi: gasOracleAbi, functionName: "getL1FeeUpperBound" },
        args: [BigInt(input.length / 2 - 1) + ENVELOPE],
      }),
    ),
  );
  return fees.reduce((sum, fee) => sum + fee, 0n);
}
