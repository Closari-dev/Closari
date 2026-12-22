// The mainnet deploy, from the launch manifest to contracts/deployments/4663.json (M8 spec §8.2). Without --broadcast it
// only simulates: every refusal and check of contracts/script/DeployMainnet.s.sol runs, and nothing is sent.
//
// It never reads, asks for or prints a private key: forge signs, with a hardware wallet or one of its keystores. The RPC
// URL comes from the variable that the manifest names. It reaches forge through the environment, not the command line, and is
// cut out of everything forge prints.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeErrorText } from "@closari/core";
import {
  type Address,
  createPublicClient,
  type Hex,
  http,
  isAddressEqual,
  keccak256,
  type PublicClient,
} from "viem";
import { stakingCodeHash } from "./code.ts";
import { type CompleteManifest, readManifest, writeInput } from "./input.ts";
import {
  type Addresses,
  CONTRACTS_DIR,
  isCreated,
  PREDICTED_PATH,
  type Prediction,
  predict,
  readPrediction,
  STEPS,
  type Step,
  samePrediction,
  writeJson,
} from "./predict.ts";

const USAGE = `usage: bun run launch:deploy [--staking] [--manifest <path>]
         simulates: runs every check and sends nothing
       bun run launch:deploy [--staking] [--manifest <path>] --broadcast [--resume] <signer>
         sends it; --resume goes on with a broadcast that was cut off
       signer: --ledger, --trezor or --account <forge keystore>, and --hd-path <path> for a hardware wallet;
         --unlocked only on a local anvil node
       --staking deploys ClsrStaking from the staking deployer, once $CLSR is in the manifest
       without --manifest it reads the file named by LAUNCH_MANIFEST`;

export const DEPLOYED_PATH = join(CONTRACTS_DIR, "deployments/4663.json");
/** What a deploy to a local fork writes: never the file that names the real contracts. */
export const LOCAL_DEPLOYED_PATH = join(CONTRACTS_DIR, "deployments/local/4663.json");

export type StakingRecord = {
  token: Address;
  /** The hash that the services compare with the chain before they treat staking as live (plan L10). */
  codeHash: Hex;
  transaction: Hex;
  block: number;
  commit: string;
  manifestHash: Hex;
};
export type Deployment = Prediction & {
  /** The block of the opening transaction: an indexer starts here. */
  block: number;
  commit: string;
  manifestHash: Hex;
  transactions: Record<Step, Hex>;
  staking: StakingRecord | null;
};

export const readDeployment = (path: string): Deployment =>
  JSON.parse(readFileSync(path, "utf8")) as Deployment;

export type Options = {
  manifest: string | undefined;
  staking: boolean;
  broadcast: boolean;
  resume: boolean;
  /** Forge's own arguments for the signer. */
  signer: string[];
};

/** Reads the command line; a text is what is wrong with it. */
export function parseArgs(argv: readonly string[]): Options | string {
  const o: Options = {
    manifest: undefined,
    staking: false,
    broadcast: false,
    resume: false,
    signer: [],
  };
  let signers = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const value = () => {
      const v = argv[++i];
      return v === undefined || v.startsWith("--") ? null : v;
    };
    if (arg === "--staking") o.staking = true;
    else if (arg === "--broadcast") o.broadcast = true;
    else if (arg === "--resume") o.resume = true;
    else if (arg === "--ledger" || arg === "--trezor" || arg === "--unlocked") {
      o.signer.push(arg);
      signers++;
    } else if (arg === "--manifest" || arg === "--account" || arg === "--hd-path") {
      const v = value();
      if (v === null) return `${arg} needs a value`;
      if (arg === "--manifest") o.manifest = v;
      else if (arg === "--account") {
        o.signer.push("--account", v);
        signers++;
      } else o.signer.push("--mnemonic-derivation-paths", v);
    } else {
      // Not repeated in full: somebody may have put a key here.
      return `unknown argument ${/^--[a-z-]+$/.test(arg) ? arg : "(hidden)"}; a key never goes on this command line`;
    }
  }
  if (o.resume && !o.broadcast) return "--resume goes with --broadcast";
  if (o.broadcast && signers !== 1) return "--broadcast needs one signer";
  if (!o.broadcast && o.signer.length) return "a signer goes with --broadcast";
  return o;
}

export type Io = {
  print: (line: string) => void;
  /** Asks the person at the keyboard; null when there is none. */
  ask: (question: string) => string | null;
};

export const confirmation = (from: Address, staking: boolean): string =>
  `${staking ? "deploy staking" : "deploy"} to 4663 from ${from}`;

export function confirm(phrase: string, ask: Io["ask"]): void {
  if (ask(`This cannot be undone. To go on, type: ${phrase}`)?.trim() !== phrase)
    throw new Error("not confirmed: nothing was sent");
}

const git = (...args: string[]): string => {
  const p = Bun.spawnSync(["git", ...args], { cwd: CONTRACTS_DIR });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return p.stdout.toString().trim();
};

/** Anvil describes itself here. No live chain does, and an empty answer does not count. */
export async function isAnvil(client: Pick<PublicClient, "request">): Promise<boolean> {
  try {
    const info: unknown = await client.request({ method: "anvil_nodeInfo" } as never);
    return typeof info === "object" && info !== null && "hardFork" in info;
  } catch {
    return false;
  }
}

/** Copies a stream line by line without the RPC URL. */
export async function copyLines(
  stream: ReadableStream<Uint8Array>,
  url: string,
  print: (line: string) => void,
) {
  const { host, pathname, search } = new URL(url);
  const secrets = [url, `${host}${pathname}${search}`, pathname.length > 1 ? pathname : ""];
  const clean = (line: string) =>
    secrets.filter(Boolean).reduce((text, s) => text.replaceAll(s, "<rpc>"), line);
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) print(clean(line.replace(/\r$/, "")));
  }
  if (rest) print(clean(rest));
}

type Run = {
  options: Options;
  script: "DeployMainnet" | "DeployStaking";
  sender: Address;
  addresses: Addresses;
  hash: Hex;
  url: string;
  local: boolean;
};
/** Where forge keeps this build and its broadcast records. Linked code gets a build folder of its own. */
const forgeDirs = (local: boolean) => ({
  FOUNDRY_OUT: "out/launch",
  FOUNDRY_CACHE_PATH: "cache/launch",
  // A record of a rehearsal must never be what --resume finds on the live chain.
  FOUNDRY_BROADCAST: local ? "broadcast/local" : "broadcast",
});

async function forge(run: Run, print: Io["print"]): Promise<void> {
  const { options, script, addresses, sender } = run;
  const args = [
    "script",
    `script/${script}.s.sol:${script}`,
    ...["--rpc-url", "rh", "--sender", sender],
    ...["--libraries", `src/lib/PriorMath.sol:PriorMath:${addresses.priorMath}`],
    ...[
      "--libraries",
      `src/lib/MarketSettlement.sol:MarketSettlement:${addresses.marketSettlement}`,
    ],
  ];
  if (options.broadcast) {
    // --slow: the next transaction goes out only after the last one has succeeded, since each builds on the ones before.
    // --skip-simulation: the node estimates each one's gas. 4663 is an Arbitrum chain, where posting the code costs gas
    // that forge's own simulation does not see, and a transaction that runs out of gas uses up its nonce for good.
    args.push("--broadcast", "--slow", "--skip-simulation", ...options.signer);
    if (options.resume) args.push("--resume");
  }
  const p = Bun.spawn(["forge", ...args], {
    cwd: CONTRACTS_DIR,
    env: {
      ...process.env,
      ...forgeDirs(run.local),
      RPC_4663: run.url,
      LAUNCH_MANIFEST_HASH: run.hash,
    },
    stdin: "inherit", // a keystore's password
    stdout: "pipe",
    stderr: "pipe",
  });
  await Promise.all([copyLines(p.stdout, run.url, print), copyLines(p.stderr, run.url, print)]);
  if ((await p.exited) !== 0)
    throw new Error(
      options.broadcast
        ? "forge stopped. If some transactions went out, run the same command with --resume: the deployer cannot start again"
        : "the simulation refused the deploy",
    );
}

type Sent = { hash: Hex; block: number };
/**
 * The transactions of a broadcast, read back from the chain: each has this sender and nonce, succeeded, and created the
 * contract that was predicted. Forge's record gives only the hashes.
 */
export async function sentTransactions(
  client: PublicClient,
  hashes: readonly Hex[],
  sender: Address,
  expected: readonly { name: string; creates: Address | null; calls?: Address }[],
): Promise<Sent[]> {
  const byNonce = new Map<number, Sent>();
  for (const hash of hashes) {
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash }),
      client.getTransactionReceipt({ hash }),
    ]);
    const want = expected[tx.nonce];
    if (!isAddressEqual(tx.from, sender) || !want)
      throw new Error(`transaction ${hash} is not one of this deploy`);
    if (receipt.status !== "success") throw new Error(`${want.name}: transaction ${hash} failed`);
    const made = receipt.contractAddress ?? null;
    if (want.creates && !(made && isAddressEqual(made, want.creates)))
      throw new Error(`${want.name} is at ${made}, and ${want.creates} was predicted`);
    if (want.calls && !(tx.to && isAddressEqual(tx.to, want.calls)))
      throw new Error(`${want.name} went to ${tx.to}, not to ${want.calls}`);
    byNonce.set(tx.nonce, { hash, block: Number(receipt.blockNumber) });
  }
  return expected.map(({ name }, nonce) => {
    const sent = byNonce.get(nonce);
    if (!sent) throw new Error(`${name} was not sent: run the same command with --resume`);
    return sent;
  });
}

/** The hashes in forge's record of the last broadcast of `script`. */
function recordedHashes(script: Run["script"], local: boolean): Hex[] {
  const dir = forgeDirs(local).FOUNDRY_BROADCAST;
  const path = join(CONTRACTS_DIR, dir, `${script}.s.sol/4663/run-latest.json`);
  const { transactions } = JSON.parse(readFileSync(path, "utf8")) as {
    transactions: { hash: Hex | null }[];
  };
  return transactions.flatMap(({ hash }) => (hash ? [hash] : []));
}

async function record(
  run: Run,
  client: PublicClient,
  prediction: Prediction,
  commit: string,
  path: string,
): Promise<Deployment> {
  const { addresses } = prediction;
  const expected = STEPS.map((step) =>
    isCreated(step)
      ? { name: step, creates: addresses[step] }
      : { name: step, creates: null, calls: addresses.timelock },
  );
  const hashes = recordedHashes("DeployMainnet", run.local);
  const sent = await sentTransactions(client, hashes, run.sender, expected);
  const deployment: Deployment = {
    ...prediction,
    block: (sent[0] as Sent).block,
    commit,
    manifestHash: run.hash,
    transactions: Object.fromEntries(
      STEPS.map((step, nonce) => [step, (sent[nonce] as Sent).hash]),
    ) as Record<Step, Hex>,
    staking: null,
  };
  // A record is written only when it is complete, so a --resume after it has nothing to add, and the staking contract may
  // have joined it since.
  if (run.options.resume && existsSync(path)) return readDeployment(path);
  writeJson(path, deployment);
  return deployment;
}

async function recordStaking(
  run: Run,
  client: PublicClient,
  token: Address,
  commit: string,
  path: string,
): Promise<StakingRecord> {
  const { staking, timelock } = run.addresses;
  const hashes = recordedHashes("DeployStaking", run.local);
  const [sent] = await sentTransactions(client, hashes, run.sender, [
    { name: "ClsrStaking", creates: staking },
  ]);
  const codeHash = stakingCodeHash(token, timelock, join(CONTRACTS_DIR, "out/launch"));
  const onChain = keccak256((await client.getCode({ address: staking })) ?? "0x");
  if (onChain !== codeHash)
    throw new Error(`ClsrStaking has the code hash ${onChain}, and this build gives ${codeHash}`);
  const { hash: transaction, block } = sent as Sent;
  const found = { token, codeHash, transaction, block, commit, manifestHash: run.hash };
  writeJson(path, { ...readDeployment(path), staking: found });
  return found;
}

/** What the person who confirms must see: every value that cannot be changed afterwards. */
function summary(m: CompleteManifest, run: Run, commit: string): string[] {
  const { addresses: a } = run;
  const lines = [
    `commit         ${commit}`,
    `manifest       sha256 ${run.hash.slice(2)}`,
    `sender         ${run.sender}`,
  ];
  if (run.options.staking)
    return [...lines, `$CLSR          ${m.clsr.token}`, `ClsrStaking    ${a.staking}`];
  return [
    ...lines,
    `owner          ${m.multisigs.owner.address}`,
    `guardian       ${m.multisigs.guardian.address}`,
    `treasury       ${m.multisigs.treasury.address}`,
    `staking from   ${m.clsr.stakingDeployer}`,
    `factory        ${a.factory}`,
    `timelock       ${a.timelock}`,
  ];
}

/** What stops a broadcast to the live chain before anybody is asked: it could not be traced or was not reviewed. */
export function liveProblem(live: {
  signer: readonly string[];
  prediction: Prediction;
  /** The committed prediction; null when there is none. */
  committed: Prediction | null;
  /** Git's list of changed files. */
  changed: string;
}): string | null {
  if (live.signer.includes("--unlocked")) return "--unlocked works only on a local anvil node";
  if (!live.committed)
    return "no contracts/deployments/4663.predicted.json: run bun run launch:predict, review it and commit it";
  if (!samePrediction(live.committed, live.prediction))
    return "contracts/deployments/4663.predicted.json is of other deployers than the manifest's";
  // The record of the main deploy may still wait for its commit when staking follows.
  const open = live.changed.split("\n").filter((l) => l && !l.endsWith("deployments/4663.json"));
  return open.length
    ? `commit this before a broadcast, so that it can be traced:\n${open.join("\n")}`
    : null;
}

/** Simulates or sends one of the two deploys. Returns the path of the record it wrote, if it sent one. */
export async function deploy(options: Options, io: Io): Promise<string | null> {
  const { manifest, hash } = readManifest(options.manifest);
  const url = process.env[manifest.chain.rpcEnv];
  if (!url) throw new Error(`${manifest.chain.rpcEnv} is not set`);
  const { deployer } = manifest;
  const { stakingDeployer, token } = manifest.clsr;
  const prediction = predict(deployer, stakingDeployer);
  if (options.staking && !token) throw new Error("clsr.token is null: $CLSR is not launched yet");

  const client = createPublicClient({ transport: http(url), pollingInterval: 1_000 });
  const chainId = await client.getChainId();
  if (chainId !== 4663) throw new Error(`the RPC is of chain ${chainId}, not 4663`);
  const local = await isAnvil(client);
  const path = local ? LOCAL_DEPLOYED_PATH : DEPLOYED_PATH;
  const commit = git("rev-parse", "HEAD");
  const run: Run = {
    options,
    script: options.staking ? "DeployStaking" : "DeployMainnet",
    sender: options.staking ? stakingDeployer : deployer,
    addresses: prediction.addresses,
    hash,
    url,
    local,
  };
  if (options.staking && options.broadcast && !existsSync(path))
    throw new Error(`${path} is missing: the main deploy comes before the staking contract`);
  if (options.broadcast && !local) {
    const problem = liveProblem({
      signer: options.signer,
      prediction,
      committed: existsSync(PREDICTED_PATH) ? readPrediction() : null,
      changed: git("status", "--porcelain", "--", ".", "../scripts/launch", "../bun.lock"),
    });
    if (problem) throw new Error(problem);
    for (const line of summary(manifest, run, commit)) io.print(line);
    confirm(confirmation(run.sender, options.staking), io.ask);
  }

  writeInput(manifest, hash);
  await forge(run, io.print);
  if (!options.broadcast) {
    io.print("simulated only: nothing was sent");
    return null;
  }
  if (options.staking) {
    const { codeHash } = await recordStaking(run, client, token as Address, commit, path);
    io.print(`ClsrStaking is live. CLSR_STAKING_CODEHASH=${codeHash}`);
  } else {
    await record(run, client, prediction, commit, path);
    io.print("deployed, at the predicted addresses");
    if (token)
      io.print("next: bun run launch:deploy --staking --broadcast, from the staking deployer");
  }
  return path;
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === "string") {
    console.error(`${options}\n${USAGE}`);
    process.exitCode = 2;
  } else {
    try {
      const path = await deploy(options, { print: console.log, ask: (q) => prompt(`${q}\n>`) });
      if (path) console.log(`wrote ${path}`);
    } catch (e) {
      // viem's own message carries the RPC URL; the errors of this repository have no short message.
      const fromChain = typeof e === "object" && e !== null && "shortMessage" in e;
      console.error(fromChain ? safeErrorText(e) : (e as Error).message);
      process.exitCode = 1;
    }
  }
}
