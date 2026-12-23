// What does this file do? `bun run launch:read <file>`, for every signer, on their own computer and before they sign.
//
// It needs a checkout of this repository with the deploy's record, and no RPC. It says for which Safe the file is, and for each
// call the contract, the function and the amounts in words. launch:batch printed the same lines when it wrote the file: the
// signers compare the two texts, and the Safe's address with the one in their app.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isAddressEqual } from "viem";
import { type BuilderFile, callOf, checksumOf } from "./batch.ts";
import { readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH, LOCAL_DEPLOYED_PATH, REHEARSAL } from "./files.ts";
import { loadManifest } from "./manifest.ts";
import { runCommand } from "./open.ts";
import { CONTRACTS_DIR } from "./predict.ts";
import { TRY_TITLE } from "./try-safe.ts";
import { inWords, type Known } from "./words.ts";

/** The stocks as they are pinned in contracts/config/assets.4663.json. */
export const pinnedStocks = (): Known["stocks"] =>
  (
    JSON.parse(readFileSync(join(CONTRACTS_DIR, "config/assets.4663.json"), "utf8")) as {
      assets: Known["stocks"];
    }
  ).assets;

export type Read = { safe: string; title: string; words: string[]; isRehearsal: boolean };
/** Reads a file of launch:batch. Throws when it is another file, or was changed since it was written. */
export function readBatchFile(text: string, addresses: Known["addresses"]): Read {
  let file: BuilderFile;
  try {
    file = JSON.parse(text) as BuilderFile;
    if (file.meta.checksum !== checksumOf(file))
      throw new Error("the file was changed after it was written: do not sign it");
  } catch (e) {
    if (e instanceof Error && e.message.includes("do not sign")) throw e;
    throw new Error("this is no file of launch:batch");
  }
  if (file.chainId !== "4663") throw new Error(`the file is for chain ${file.chainId}, not 4663`);
  if (file.transactions.some(({ value }) => value !== "0"))
    throw new Error("the file sends ETH, which no file of launch:batch does: do not sign it");
  const { name: title, createdFromSafeAddress: safe } = file.meta;
  const known = { addresses, stocks: pinnedStocks() };
  return {
    ...{ safe, title, isRehearsal: title.includes(REHEARSAL) },
    words: inWords(file.transactions.map(callOf), safe, known),
  };
}

/** The manifest's name for a Safe, on a computer that has the manifest. */
function roleOf(safe: string, isTry: boolean): string {
  const path = process.env.LAUNCH_MANIFEST;
  if (!path) return "";
  const found = Object.entries(loadManifest(path).multisigs).find(([, m]) =>
    isAddressEqual(m.address as `0x${string}`, safe as `0x${string}`),
  );
  if (isTry)
    return found ? `: THIS IS THE REAL ${found[0].toUpperCase()} MULTISIG, DO NOT SIGN` : "";
  return found ? `, the ${found[0]} multisig` : ", NONE OF THE MANIFEST'S MULTISIGS";
}

if (import.meta.main) {
  const [path, ...rest] = process.argv.slice(2);
  if (!path || rest.length) {
    console.error("usage: bun run launch:read <file>");
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const text = readFileSync(path, "utf8");
      const record = text.includes(REHEARSAL) ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
      const addresses = existsSync(record) ? readDeployment(record).addresses : null;
      const { title, safe, words, isRehearsal } = readBatchFile(text, addresses);
      const isTry = title === TRY_TITLE;
      if (isRehearsal) console.log("THIS IS A REHEARSAL'S FILE. NEVER SIGN IT.");
      else if (!addresses && !isTry)
        console.log(
          "NOTICE: this checkout has no record of the deploy (contracts/deployments/4663.json), so it does not know our " +
            "contracts. Pull the newest commit and read the file again.",
        );
      console.log(`${title}, for the Safe ${safe}${roleOf(safe, isTry)}`);
      for (const line of words) console.log(line);
      return !isRehearsal;
    });
}
