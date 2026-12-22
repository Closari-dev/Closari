// A harmless file for Safe's Transaction Builder, to see once how signing works before the launch day:
//
//   bun run launch:batch --try --safe <address>
//
// It is for a throwaway Safe on chain 4663, never for one of the launch's multisigs: the deploy refuses a Safe that was used.
// The file has the same writer and format as the real ones, and its two calls change nothing. With RPC_4663 set, the Safe
// also goes through the check of its creation that the deploy makes.
import { join } from "node:path";
import { iUSDGAbi } from "@closari/core";
import {
  type Address,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
} from "viem";
import { builderFile, type Transaction } from "./batch.ts";
import { PINNED } from "./input.ts";
import { loadManifest } from "./manifest.ts";
import { CONTRACTS_DIR, writeJson } from "./predict.ts";
import { checkCreation } from "./safe.ts";

const FILE = "launch/try.json";
export const TRY_USAGE = "usage: bun run launch:batch --try --safe <address>";

/** The Safe of the command line; a text is what is wrong with it; null when it is not about a trial. */
export function parseTry(argv: readonly string[]): { safe: Address } | string | null {
  if (!argv.includes("--try")) return null;
  const [option, safe = ""] = argv.filter((arg) => arg !== "--try");
  return argv.length === 3 && option === "--safe" && isAddress(safe)
    ? { safe: getAddress(safe) }
    : TRY_USAGE;
}

/** 0 ETH from the Safe to itself, and a permission to spend 0 USDG. */
export const tryCalls = (safe: Address): Transaction[] => [
  { to: safe, data: "0x" },
  {
    to: PINNED.usdg.address,
    data: encodeFunctionData({ abi: iUSDGAbi, functionName: "approve", args: [safe, 0n] }),
  },
];

/** What the signer must see in Safe's app. */
export const trySteps = (safe: Address): string[] => [
  `1. In the app of ${safe}, "Transaction Builder" opens the file without a warning and lists two transactions.`,
  `2. One sends 0 ETH to ${safe}. The other one calls approve on ${PINNED.usdg.address} (USDG) with the amount 0.`,
  "3. After signing and executing, the history shows one transaction with both calls, a success, and no balance has changed.",
];

export async function makeTry(
  safe: Address,
  print: (line: string) => void,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): Promise<string> {
  const path = env.LAUNCH_MANIFEST;
  const real = path ? Object.entries(loadManifest(path).multisigs) : [];
  const role = real.find(([, m]) => isAddress(m.address) && isAddressEqual(m.address, safe))?.[0];
  if (role)
    throw new Error(
      `${safe} is the ${role} multisig: take a throwaway Safe, the deploy refuses one that was used`,
    );
  const transactions = tryCalls(safe);
  if (env.RPC_4663) {
    const client = createPublicClient({ transport: http(env.RPC_4663) });
    const chainId = await client.getChainId();
    if (chainId !== 4663) throw new Error(`the RPC is of chain ${chainId}, not 4663`);
    const fault = await checkCreation(client, safe);
    if (fault) throw new Error(`${safe}: ${fault}. The deploy would refuse such a multisig`);
    for (const call of transactions) await client.call({ account: safe, ...call });
    print("the deploy's check of a multisig's creation accepts this Safe");
  } else print("RPC_4663 is not set: the Safe itself was not looked at");
  const words = ["A trial: 0 ETH to the Safe itself, and a permission to spend 0 USDG."];
  writeJson(join(CONTRACTS_DIR, FILE), builderFile("try", words, safe, transactions, now));
  print(`file            contracts/${FILE}`);
  for (const line of trySteps(safe)) print(line);
  return `contracts/${FILE}`;
}
