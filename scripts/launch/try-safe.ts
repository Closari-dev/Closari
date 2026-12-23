// A harmless file for Safe's Transaction Builder, to see before the launch that the signers can sign:
//
//   bun run launch:batch --try --safe <address>
//
// The people of each multisig make a throwaway Safe with the same owners and the same threshold, and execute this file with
// it. It is never for one of the three multisigs: the deploy refuses a Safe that was used. The file has the same writer and
// format as the real ones, and its two calls change nothing. With RPC_4663 set, the Safe also goes through the check of its
// creation that the deploy makes; with LAUNCH_MANIFEST as well, its owners are compared with the manifest's.
import { join } from "node:path";
import { iUSDGAbi } from "@closari/core";
import {
  type Abi,
  type AbiFunction,
  type Address,
  createPublicClient,
  encodeFunctionData,
  getAbiItem,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  type PublicClient,
  parseAbi,
} from "viem";
import { builderFile, type Call, callsHash } from "./batch.ts";
import { TRY_TITLE } from "./files.ts";
import { PINNED } from "./input.ts";
import { isPlaceholder, type LaunchManifest, loadManifest } from "./manifest.ts";
import { CONTRACTS_DIR, writeJson } from "./predict.ts";
import { checkCreation } from "./safe.ts";
import { hashLines, readSafe, type SafeVersion } from "./safe-tx.ts";
import { inWords } from "./words.ts";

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
export function tryCalls(safe: Address): Call[] {
  const args = [safe, 0n] as const;
  const item = getAbiItem({ abi: iUSDGAbi as Abi, name: "approve" }) as AbiFunction;
  const data = encodeFunctionData({ abi: iUSDGAbi, functionName: "approve", args });
  return [
    { to: safe, data: "0x" },
    { to: PINNED.usdg.address, data, method: { item, args } },
  ];
}

/** What the signer must see in Safe's app. */
export const trySteps = (safe: Address): string[] => [
  `1. In the app of ${safe}, "Transaction Builder" opens the file without a warning and lists two transactions.`,
  `2. One sends 0 ETH to ${safe}. The other one calls approve on ${PINNED.usdg.address} (USDG) with the amount 0.`,
  '3. Before anybody signs: in the app, open the transaction and its tab "Hashes". The nonce and safeTxHash are the ones above, character by character.',
  "4. The hardware wallet shows the domain hash and the message hash. Both are the ones above. If one is not, nobody signs, and you tell the team: that is what this practice is for.",
  "5. Whoever executes compares the safeTxHash once more, right before.",
  "6. After executing, the history shows one transaction with both calls, a success, and no balance has changed.",
];

const ownersAbi = parseAbi([
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
]);
type Signers = Record<string, { owners: readonly string[]; threshold: number }>;
/** The multisigs whose signers the manifest names already, and the roles that are still open. */
function signersOf(multisigs: LaunchManifest["multisigs"]): { named: Signers; open: string[] } {
  const named: Signers = {};
  const open: string[] = [];
  for (const [role, { owners, threshold }] of Object.entries(multisigs))
    if (isPlaceholder(owners) || isPlaceholder(threshold) || owners.some(isPlaceholder))
      open.push(role);
    else named[role] = { owners, threshold };
  return { named, open };
}
/** Those that have this Safe's owners and threshold. */
async function twinsOf(client: PublicClient, safe: Address, multisigs: Signers): Promise<string[]> {
  const read = { address: safe, abi: ownersAbi } as const;
  const owners = await client.readContract({ ...read, functionName: "getOwners" });
  const threshold = await client.readContract({ ...read, functionName: "getThreshold" });
  const list = (all: readonly string[]) =>
    all
      .map((a) => a.toLowerCase())
      .sort()
      .join();
  return Object.entries(multisigs)
    .filter(([, m]) => list(m.owners) === list(owners) && BigInt(m.threshold) === threshold)
    .map(([role]) => role);
}

export async function makeTry(
  safe: Address,
  print: (line: string) => void,
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
): Promise<string> {
  const multisigs = env.LAUNCH_MANIFEST ? loadManifest(env.LAUNCH_MANIFEST).multisigs : null;
  const role = Object.entries(multisigs ?? {}).find(
    ([, m]) => isAddress(m.address) && isAddressEqual(m.address, safe),
  )?.[0];
  if (role)
    throw new Error(
      `${safe} is the ${role} multisig: take a throwaway Safe, the deploy refuses one that was used`,
    );
  if (!multisigs)
    print(
      "LAUNCH_MANIFEST is not set: make sure yourself that this is none of the three multisigs. The deploy refuses one that was used",
    );
  const transactions = tryCalls(safe);
  let known: { nonce: bigint; version: SafeVersion | null } = { nonce: 0n, version: null };
  if (env.RPC_4663) {
    const client = createPublicClient({ transport: http(env.RPC_4663) }) as PublicClient;
    const chainId = await client.getChainId();
    if (chainId !== 4663) throw new Error(`the RPC is of chain ${chainId}, not 4663`);
    const fault = await checkCreation(client, safe);
    if (fault) throw new Error(`${safe}: ${fault}. The deploy would refuse such a multisig`);
    for (const { to, data } of transactions) await client.call({ account: safe, to, data });
    print("the deploy's check of a multisig's creation accepts this Safe");
    known = await readSafe(client, safe);
    if (multisigs) {
      const { named, open } = signersOf(multisigs);
      const twins = await twinsOf(client, safe, named);
      const missing = open.length
        ? `the manifest does not name the signers of the ${open.join(" and the ")} multisig yet`
        : "";
      if (twins.length)
        print(`its owners and threshold are those of the ${twins.join(" and the ")} multisig`);
      else if (missing) print(`${missing}: whose signers these are was not checked`);
      else
        print(
          "NONE of the manifest's multisigs has these owners and this threshold: this try proves nothing about them",
        );
    }
  } else print("RPC_4663 is not set: the Safe itself was not looked at");
  const words = inWords(transactions, safe, { addresses: null, stocks: {} });
  writeJson(join(CONTRACTS_DIR, FILE), builderFile(TRY_TITLE, words, safe, transactions, now));
  for (const line of words) print(line);
  print(`file            contracts/${FILE}`);
  print(`calls hash      ${callsHash(safe, transactions)}`);
  if (!known.version) print("The Safe's version decides which of these hashes the app shows:");
  for (const line of hashLines(safe, transactions, known.nonce, known.version)) print(line);
  print(
    `every signer    bun run launch:read contracts/${FILE} --nonce ${known.nonce} --no-manifest`,
  );
  for (const line of trySteps(safe)) print(line);
  return `contracts/${FILE}`;
}
