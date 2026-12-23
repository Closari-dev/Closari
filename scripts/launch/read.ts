// What does this file do? `bun run launch:read <file>`, for every signer, on their own computer and before they sign.
//
// It needs a checkout of this repository with the deploy's record, and no RPC. It says for which multisig the file is, and for
// each call the contract, the function and the amounts in words. launch:batch printed the same lines when it wrote the file:
// the signers compare the two texts, the Safe's address with the one in their app, and the calls hash with the one that they
// got another way than the file. Somebody may have changed the file on its way, and Safe's checksum can be made anew by anyone,
// so nothing that stands in it is printed as it stands, and every error of its contents says only that.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, isAddress, isAddressEqual } from "viem";
import { type BuilderFile, callOf, callsHash, checksumOf, type FileCall } from "./batch.ts";
import { type Deployment, type Role, readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH, LOCAL_DEPLOYED_PATH, TITLES, TRY_TITLE } from "./files.ts";
import { loadManifest } from "./manifest.ts";
import { runCommand } from "./open.ts";
import { CONTRACTS_DIR } from "./predict.ts";
import { complain, say } from "./terminal.ts";
import { tryCalls } from "./try-safe.ts";
import { inWords, type Known, type Transaction } from "./words.ts";

/** The stocks as they are pinned in contracts/config/assets.4663.json. */
export const pinnedStocks = (): Known["stocks"] =>
  (
    JSON.parse(readFileSync(join(CONTRACTS_DIR, "config/assets.4663.json"), "utf8")) as {
      assets: Known["stocks"];
    }
  ).assets;

const DONT = "do not sign it";
const BYTES = /^0x([0-9a-f]{2})*$/i;
const NAME = /^\w+$/;
/** The app makes a call from its data or from its method: an entry with both could show one thing and do another. */
const isCall = ({ to, data, contractMethod: method }: FileCall): boolean =>
  isAddress(to) &&
  (method === null
    ? typeof data === "string" && BYTES.test(data)
    : data === null &&
      NAME.test(method.name) &&
      method.inputs.every(({ name }) => NAME.test(name)));

type Titled = { file: BuilderFile; title: string; isRehearsal: boolean };
/** A file as launch:batch writes one. Throws when it is another file, or was changed since it was written. */
export function parseBatchFile(text: string): Titled {
  let file: BuilderFile;
  let sum: string;
  try {
    file = JSON.parse(text) as BuilderFile;
    sum = checksumOf(file);
  } catch {
    throw new Error("this is no file of launch:batch");
  }
  const { name: title, checksum } = file.meta;
  if (checksum !== sum) throw new Error(`the file was changed after it was written: ${DONT}`);
  const isRehearsal = TITLES.local.has(title);
  if (!isRehearsal && !TITLES.live.has(title))
    throw new Error(`the file's title is none that launch:batch writes: ${DONT}`);
  return { file, title, isRehearsal };
}

export type Read = {
  safe: Address;
  /** Null for the trial file, which is for none of the three. */
  role: Role | null;
  title: string;
  words: string[];
  hash: string;
  isRehearsal: boolean;
};
type Recorded = Pick<Deployment, "addresses" | "multisigs">;
export function readBatchFile(text: string, record: Recorded | null): Read {
  const { file, title, isRehearsal } = parseBatchFile(text);
  if (file.chainId !== "4663") throw new Error(`the file is for another chain than 4663: ${DONT}`);
  const { createdFromSafeAddress: safe } = file.meta;
  let transactions: Transaction[];
  let words: string[];
  let sendsEth: boolean;
  try {
    if (!isAddress(safe) || !file.transactions.every(isCall)) throw new Error();
    sendsEth = file.transactions.some(({ value }) => value !== "0");
    transactions = file.transactions.map(callOf);
    words = inWords(transactions, safe, {
      ...{ addresses: record?.addresses ?? null, stocks: pinnedStocks() },
    });
  } catch {
    throw new Error(`the file holds something that launch:batch does not write: ${DONT}`);
  }
  if (sendsEth) throw new Error(`the file sends ETH, which no file of launch:batch does: ${DONT}`);

  const role =
    (["owner", "guardian", "treasury"] as const).find(
      (r) => record && isAddressEqual(record.multisigs[r], safe),
    ) ?? null;
  const hash = callsHash(safe, transactions);
  if (title === TRY_TITLE) {
    if (role) throw new Error(`the trial file is for the real ${role} multisig: ${DONT}`);
    if (hash !== callsHash(safe, tryCalls(safe)))
      throw new Error(`the file is called a trial and does something else: ${DONT}`);
  } else if (!record)
    throw new Error(
      "this checkout has no record of the deploy (contracts/deployments/4663.json), so it knows neither our contracts nor " +
        "our multisigs. Pull the newest commit and read the file again",
    );
  else if (!role)
    throw new Error(
      `the file is for ${safe}, which is none of the three multisigs in the record of the deploy: ${DONT}`,
    );
  return { safe, role, title, words, hash, isRehearsal };
}

/** What a signer sees of a file. */
export const linesOf = ({ safe, role, title, words, hash, isRehearsal }: Read): string[] => [
  ...(isRehearsal ? ["THIS IS A REHEARSAL'S FILE. NEVER SIGN IT."] : []),
  `${title}, for ${role ? `the ${role} multisig` : "the Safe"} ${safe}`,
  ...words,
  `calls hash      ${hash}`,
  ...(isRehearsal
    ? []
    : [
        "Sign only when this hash is the one that you got another way than the file, and the Safe is the one in your app.",
      ]),
];

/** Before the deploy only the manifest names the multisigs, on a computer that has it. */
function checkTrial(safe: Address): void {
  const path = process.env.LAUNCH_MANIFEST;
  const found = Object.entries(path ? loadManifest(path).multisigs : {}).find(
    ([, m]) => isAddress(m.address) && isAddressEqual(m.address, safe),
  );
  if (found) throw new Error(`the trial file is for the real ${found[0]} multisig: ${DONT}`);
}

if (import.meta.main) {
  const [path, ...rest] = process.argv.slice(2);
  if (!path || rest.length) {
    complain("usage: bun run launch:read <file>");
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const text = readFileSync(path, "utf8");
      const { isRehearsal } = parseBatchFile(text);
      const at = isRehearsal ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
      const read = readBatchFile(text, existsSync(at) ? readDeployment(at) : null);
      if (!read.role) checkTrial(read.safe);
      for (const line of linesOf(read)) say(line);
      return !isRehearsal;
    });
}
