// What does this file do? `bun run launch:read <file>`, for every signer, on their own computer and before they sign.
//
// It needs a checkout of this repository with the deploy's record, and an RPC only to look at the Safe's nonce. It says for which multisig the file is, and for
// each call the contract, the function and the amounts in words. launch:batch printed the same lines when it wrote the file:
// the signers compare the two texts, the Safe's address with the one in their app, and the calls hash with the one that they
// got another way than the file. Somebody may have changed the file on its way, and Safe's checksum can be made anew by anyone,
// so nothing that stands in it is printed as it stands, and every error of its contents says only that.
//
// The file is not what they sign: that is the transaction which waits in the app, and another signer has put it there. With
// its nonce this works out the hashes that the app and the hardware wallet must show for this file's calls (safe-tx.ts).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chain as core } from "@closari/core";
import {
  type Address,
  createPublicClient,
  decodeFunctionData,
  isAddress,
  isAddressEqual,
  type PublicClient,
} from "viem";
import {
  type BuilderFile,
  builderFile,
  type Call,
  callOf,
  callsHash,
  checksumOf,
  fileText,
  send,
} from "./batch.ts";
import { CHAIN_ID, checkChain, RPC } from "./chain.ts";
import { type Deployment, type Role, readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH, LOCAL_DEPLOYED_PATH, TITLES, TRY_TITLE, titleOf } from "./files.ts";
import { loadManifest } from "./manifest.ts";
import { runCommand } from "./open.ts";
import { patient } from "./pace.ts";
import { CONTRACTS_DIR, type Views } from "./predict.ts";
import { askSafe, hashLines, type SafeVersion } from "./safe-tx.ts";
import { madeByHub } from "./stock-views.ts";
import { complain, errorText, oneLine, say } from "./terminal.ts";
import { tryCalls } from "./try-safe.ts";
import { type Origin, voidedMarkets } from "./void.ts";
import {
  abiOf,
  calendarFaults,
  inWords,
  type Known,
  strangeIn,
  type Transaction,
} from "./words.ts";

/** The stocks as they are pinned in contracts/config/assets.8453.json, by the views in the record of the deploy. */
export const pinnedStocks = (views: Views = {}): Known["stocks"] => {
  const { assets } = JSON.parse(
    readFileSync(join(CONTRACTS_DIR, "config/assets.8453.json"), "utf8"),
  ) as { assets: Known["stocks"] };
  return Object.fromEntries(
    Object.entries(assets).map(([ticker, asset]) => {
      const view = views[ticker];
      return [ticker, view ? { ...asset, token: view } : asset];
    }),
  );
};

const DONT = "do not sign it";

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

/** The file that launch:batch would write for these calls. A call to one of our contracts gets its name and its arguments. */
export function fileOf(
  title: string,
  safe: Address,
  calls: readonly Transaction[],
  addresses: Known["addresses"],
  createdAt = 0,
  views?: Views,
  former?: Known["former"],
): BuilderFile {
  const written = calls.map(({ to, data }): Call => {
    const abi = abiOf(to, addresses);
    if (!abi) return { to, data };
    try {
      const { functionName, args } = decodeFunctionData({ abi, data });
      return send(to, abi, functionName, args ?? []);
    } catch {
      return { to, data };
    }
  });
  const words = inWords(calls, safe, { addresses, stocks: pinnedStocks(views), former });
  return builderFile(title, words, safe, written, createdAt);
}

export type Read = {
  safe: Address;
  /** Null for the trial file, which is for none of the three. */
  role: Role | null;
  title: string;
  calls: Transaction[];
  words: string[];
  hash: string;
  isRehearsal: boolean;
};
type Recorded = Pick<Deployment, "addresses" | "multisigs" | "formerViews"> & { views?: Views };
export function readBatchFile(text: string, record: Recorded | null): Read {
  const { file, title, isRehearsal } = parseBatchFile(text);
  if (file.chainId !== String(CHAIN_ID))
    throw new Error(`the file is for another chain than ${CHAIN_ID}: ${DONT}`);
  const { createdFromSafeAddress: safe } = file.meta;
  if (!isAddress(safe)) throw new Error(`the file names no Safe: ${DONT}`);
  const role =
    (["owner", "guardian", "treasury"] as const).find(
      (r) => record && isAddressEqual(record.multisigs[r], safe),
    ) ?? null;
  if (title === TRY_TITLE) {
    if (role) throw new Error(`the trial file is for the real ${role} multisig: ${DONT}`);
  } else if (!record)
    throw new Error(
      "this checkout has no record of the deploy (contracts/deployments/8453.json), so it knows neither our contracts nor " +
        "our multisigs. Pull the newest commit and read the file again",
    );
  else if (!role)
    throw new Error(
      `the file is for ${safe}, which is none of the three multisigs in the record of the deploy: ${DONT}`,
    );

  const addresses = record?.addresses ?? null;
  let calls: Transaction[] = [];
  let sendsEth = false;
  let written = "";
  try {
    sendsEth = file.transactions.some(({ value }) => value !== "0");
    calls = file.transactions.map(callOf);
    if (!Number.isSafeInteger(file.createdAt)) throw new Error();
    written = fileText(
      fileOf(title, safe, calls, addresses, file.createdAt, record?.views, record?.formerViews),
    );
  } catch {}
  if (sendsEth) throw new Error(`the file sends ETH, which no file of launch:batch does: ${DONT}`);
  // The app may read a value in another way than this tool, so only the one way of writing it counts. A mail program may
  // have changed the ends of the lines.
  if (!written || text.replaceAll("\r\n", "\n").trim() !== written.trim())
    throw new Error(`the file holds something that launch:batch does not write: ${DONT}`);
  // The calls hash comes from the computer that made the file. Only this checkout can say whether the hours are right.
  const isCorrection = [false, true].some(
    (executes) => title === titleOf("correct", { isRehearsal, executes }),
  );
  const hours = addresses ? calendarFaults(calls, addresses, isCorrection) : [];
  if (hours.length)
    throw new Error(
      `the trading hours in this file are not those of this checkout's calendar: ${DONT}. If this checkout is not the newest commit, pull and read the file again\n${hours.join("\n")}`,
    );
  const known = {
    ...{ addresses, stocks: pinnedStocks(record?.views), former: record?.formerViews },
  };
  const words = inWords(calls, safe, known);

  const hash = callsHash(safe, calls);
  if (title === TRY_TITLE && hash !== callsHash(safe, tryCalls(safe)))
    throw new Error(`the file is called a trial and does something else: ${DONT}`);
  const strange = strangeIn(calls, safe, known);
  if (strange.length)
    throw new Error(
      `the file holds something that this checkout does not know: ${DONT}. If this checkout is not the newest commit, pull and read the file again\n${strange.join("\n")}`,
    );
  return { safe, role, title, calls, words, hash, isRehearsal };
}

/** What a signer knows besides the file. */
export type Signing = {
  /** The nonce that the app shows. */
  nonce: bigint | null;
  version: SafeVersion | null;
  /** The Safe as the RPC has it; null without an RPC or without an answer. */
  chain: { nonce: bigint } | null;
  /** False when neither the record nor the manifest could tell whether a trial's Safe is a real one. */
  knowsMultisigs: boolean;
};
/** What a signer sees of a file. The last line says whether the check is complete. */
export function linesOf(read: Read, { nonce, version, chain, knowsMultisigs }: Signing): string[] {
  const { safe, role, title, calls, words, hash, isRehearsal } = read;
  const lines = [
    ...(isRehearsal ? ["THIS IS A REHEARSAL'S FILE. NEVER SIGN IT."] : []),
    `${title}, for ${role ? `the ${role} multisig` : "the Safe"} ${safe}`,
    ...words,
    `calls hash      ${hash}`,
  ];
  if (nonce === null)
    lines.push(
      "DO NOT SIGN YET: the file says nothing about what is queued in the app. Run this again with --nonce and the nonce that the app shows, and compare the hashes.",
    );
  else {
    if (!version && calls.length > 1)
      lines.push("The Safe's version decides which of these hashes the app shows:");
    lines.push(...hashLines(safe, calls, nonce, version));
    if (!chain) lines.push("NOTICE: the nonce was not compared with the chain (RPC_8453)");
    else if (nonce > chain.nonce)
      lines.push(
        `NOTICE: the Safe's next nonce is ${chain.nonce}, not ${nonce}: something else has to be executed first. Do you know what it is?${role === "guardian" ? ` If it is the prepared --close-deposits: do not wait behind it, set the nonce ${chain.nonce} in the app.` : ""}`,
      );
    if (!isRehearsal)
      lines.push(
        'Sign only when all of this is true. The Safe is the one in your app. The calls hash is the one that you got another way than the file. The app shows this nonce and this safeTxHash (open the transaction, tab "Hashes"). Your hardware wallet shows this domain hash and this message hash. Whoever executes compares the safeTxHash once more.',
      );
  }
  if (!knowsMultisigs)
    lines.push(
      `NOT CHECKED: whether ${safe} is one of the launch's real multisigs. There is no record of the deploy here, and LAUNCH_MANIFEST is not set.`,
    );
  return lines;
}

/** The stocks of a file as our hub on the chain has them, and the markets of a void as our factory has them. */
async function readChain(
  rpc: string | undefined,
  record: Deployment | null,
  calls: readonly Transaction[],
): Promise<Origin> {
  if (!record) return { lines: [], faults: [], isChecked: true };
  const tokens = Object.fromEntries(
    Object.entries(pinnedStocks()).map(([ticker, { token }]) => [ticker, token]),
  );
  const ask = async (url: string) => {
    const client = createPublicClient({ transport: patient(url) }) as PublicClient;
    await checkChain(client);
    return both(client);
  };
  const known = { stocks: pinnedStocks(record.views), former: record.formerViews };
  const both = async (client: PublicClient | null): Promise<Origin> => {
    const [hub, factory] = await Promise.all([
      madeByHub(client, record, tokens, calls),
      voidedMarkets(client, record.addresses, known, calls),
    ]);
    return {
      lines: [...hub.lines, ...factory.lines],
      faults: [...hub.faults, ...factory.faults],
      isChecked: hub.isChecked && factory.isChecked,
    };
  };
  return rpc ? ask(rpc).catch(() => both(null)) : both(null);
}
const EXAMPLE_RPC = `${RPC}=${core.BASE.publicRpcUrl}`;

/** Before the deploy only the manifest names the multisigs, on a computer that has it. */
function checkTrial(safe: Address, path: string): void {
  const found = Object.entries(loadManifest(path).multisigs).find(
    ([, m]) => isAddress(m.address) && isAddressEqual(m.address, safe),
  );
  if (found) throw new Error(`the trial file is for the real ${found[0]} multisig: ${DONT}`);
}

export const READ_USAGE =
  "usage: bun run launch:read <file> --nonce <the nonce that the app shows> [--no-manifest]\n" +
  "       --no-manifest: for a trial file, on a computer without the manifest";
export function parseRead(
  argv: readonly string[],
): { path: string; nonce: bigint | null; noManifest: boolean } | string {
  let path: string | undefined;
  let nonce: bigint | null = null;
  let noManifest = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--no-manifest") noManifest = true;
    else if (arg === "--nonce") {
      const value = argv[++i] ?? "";
      if (!/^(0|[1-9][0-9]{0,8})$/.test(value)) return READ_USAGE;
      nonce = BigInt(value);
    } else if (arg.startsWith("--") || path !== undefined) return READ_USAGE;
    else path = arg;
  }
  return path ? { path, nonce, noManifest } : READ_USAGE;
}

if (import.meta.main) {
  const parsed = parseRead(process.argv.slice(2));
  if (typeof parsed === "string") {
    complain(parsed);
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const { path, nonce, noManifest } = parsed;
      const text = readFileSync(path, "utf8");
      const { isRehearsal } = parseBatchFile(text);
      const at = isRehearsal ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
      const record = existsSync(at) ? readDeployment(at) : null;
      const read = readBatchFile(text, record);
      const { LAUNCH_MANIFEST: manifest, RPC_8453: rpc } = process.env;
      if (!read.role && manifest) checkTrial(read.safe, manifest);
      const chain = rpc
        ? await askSafe(rpc, read.safe).catch((e) => {
            say(`NOTICE: the Safe could not be read: ${errorText(e)}`);
            return null;
          })
        : null;
      if (chain && nonce !== null && nonce < chain.nonce)
        throw new Error(
          `the Safe has used the nonce ${nonce} already, its next one is ${chain.nonce}: ${DONT}. Was this file executed before?`,
        );
      const version =
        chain?.version ?? (read.role && record ? record.safeVersions[read.role] : null);
      const knowsMultisigs = record !== null || manifest !== undefined;
      const hub = await readChain(rpc, record, read.calls);
      if (hub.faults.length)
        throw new Error(
          `a stock or a market in this file is none of ours: ${DONT}\n${hub.lines.map(oneLine).join("\n")}`,
        );
      for (const line of [
        ...hub.lines,
        ...linesOf(read, { nonce, version, chain, knowsMultisigs }),
      ])
        say(line);
      if (!hub.isChecked)
        say(
          `NOT CHECKED: whether the views and markets in this file are ours. Set ${RPC}, ${EXAMPLE_RPC} is enough, and read it again before you sign`,
        );
      return hub.isChecked && !isRehearsal && nonce !== null && (knowsMultisigs || noManifest);
    });
}
