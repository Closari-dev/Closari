// The mainnet deploy, from the launch manifest to contracts/deployments/4663.json (M8 spec §8.2). Without --broadcast it only
// simulates: every refusal and check of contracts/script/DeployMainnet.s.sol runs, and nothing is sent.
//
// How far a deploy has come is read from the chain, every time. A run that goes on after a stop (--continue) makes every
// check again with the manifest as it is now, and sends only the steps that are missing.
//
// It never reads, asks for or prints a private key: forge signs, with a hardware wallet or one of its keystores. The RPC
// URL comes from the variable that the manifest names. It reaches forge through the environment, not the command line, and is
// cut out of everything forge prints.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  createPublicClient,
  formatEther,
  getAddress,
  type Hex,
  http,
  isAddressEqual,
  keccak256,
  type PublicClient,
  parseAbi,
  slice,
} from "viem";
import chainPins from "../../contracts/config/chain.4663.json";
import { ciProblem } from "./ci.ts";
import { checkCode, deployValues, type Mismatch, stakingCodeHash } from "./code.ts";
import { DEPLOYED_PATH, FILES, LOCAL_DEPLOYED_PATH, misplacedFiles, notedPath } from "./files.ts";
import {
  broadcastFolder,
  buildFolder,
  buildPlain,
  environmentProblem,
  type Mode,
  runScript,
  type ScriptRun,
} from "./forge.ts";
import {
  type CodeHashes,
  codeHashes,
  committedHashes,
  DEPLOYED_BY,
  hashProblems,
  linkedCreation,
  readArtifact,
} from "./hashes.ts";
import { type CompleteManifest, PINNED, readManifest, writeInput } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import { usdg } from "./pool.ts";
import {
  CONTRACTS_DIR,
  PREDICTED_PATH,
  type Prediction,
  predict,
  predictionsProblem,
  readPredictions,
  type Step,
  samePrediction,
  writeJson,
} from "./predict.ts";
import {
  checkHistory,
  type DeployStep,
  findTransactions,
  mainSteps,
  nextAction,
  readProgress,
  stakingSteps,
  stepInput,
} from "./progress.ts";
import { checkCreation } from "./safe.ts";
import { readSafe, type SafeVersion } from "./safe-tx.ts";
import { ask, complain, errorText, say } from "./terminal.ts";

const USAGE = `usage: bun run launch:deploy [--staking] [--continue] [--manifest <path>]
         simulates: runs every check and sends nothing
       bun run launch:deploy [--staking] [--continue] [--manifest <path>] --broadcast <signer>
         sends it
       --continue goes on with a deploy that stopped, from the step at which the chain is
       signer: --ledger, --trezor or --account <forge keystore>, and --hd-path <path> for a hardware wallet;
         --unlocked only on a local anvil node
       --staking deploys ClsrStaking from the staking deployer, once $CLSR is in the manifest
       without --manifest it reads the file named by LAUNCH_MANIFEST`;

export type StakingRecord = {
  token: Address;
  /** The hash that the services compare with the chain before they treat staking as live (plan L10). */
  codeHash: Hex;
  transaction: Hex;
  block: number;
  commit: string;
  manifestHash: Hex;
};
/** Whoever signs a file of launch:batch. */
export type Role = "owner" | "guardian" | "treasury";
export type Deployment = Prediction & {
  /** launch:read takes a file for one of these and for no other Safe. */
  multisigs: Record<Role, Address>;
  /** It decides through which contract Safe's app makes several calls, and so what the signers see. */
  safeVersions: Record<Role, SafeVersion>;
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
  goesOn: boolean;
  /** Forge's own arguments for the signer. */
  signer: string[];
};

/** Reads the command line; a text is what is wrong with it. */
export function parseArgs(argv: readonly string[]): Options | string {
  const o: Options = {
    manifest: undefined,
    staking: false,
    broadcast: false,
    goesOn: false,
    signer: [],
  };
  let signers = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--staking") o.staking = true;
    else if (arg === "--broadcast") o.broadcast = true;
    else if (arg === "--continue") o.goesOn = true;
    else if (arg === "--ledger" || arg === "--trezor" || arg === "--unlocked") {
      o.signer.push(arg);
      signers++;
    } else if (arg === "--manifest" || arg === "--account" || arg === "--hd-path") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) return `${arg} needs a value`;
      if (arg === "--manifest") o.manifest = value;
      else if (arg === "--account") {
        o.signer.push("--account", value);
        signers++;
      } else o.signer.push("--mnemonic-derivation-paths", value);
    } else {
      // Not repeated in full: somebody may have put a key here.
      return `unknown argument ${/^--[a-z-]+$/.test(arg) ? arg : "(hidden)"}; a key never goes on this command line`;
    }
  }
  if (o.broadcast && signers !== 1) return "--broadcast needs one signer";
  if (!o.broadcast && o.signer.length) return "a signer goes with --broadcast";
  return o;
}

export type Io = {
  print: (line: string) => void;
  /** Asks the person at the keyboard; null when there is none. */
  ask: (question: string) => string | null;
};

/** What this repository says about a broadcast. Tests give their own. */
export type Repository = {
  commit: string;
  /** Git's list of changed files. */
  changed: string;
  /** What CI says about the commit: null when it accepted it. */
  ci: () => Promise<string | null>;
  /** The committed predictions, of the deployer and of a spare one. */
  predictions: readonly Prediction[];
  codeHashes: CodeHashes;
  /** Where a live deploy is recorded. */
  recordPath: string;
};
export function git(...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd: join(CONTRACTS_DIR, "..") });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return p.stdout.toString().trim();
}
export function readRepository(): Repository {
  const commit = git("rev-parse", "HEAD");
  return {
    commit,
    changed: git("status", "--porcelain"),
    ci: () => ciProblem(git("remote", "get-url", "origin"), commit),
    predictions: existsSync(PREDICTED_PATH) ? readPredictions() : [],
    codeHashes: committedHashes(),
    recordPath: DEPLOYED_PATH,
  };
}

/** The phrase that sends something. It names what cannot be taken back. */
export function confirmation(run: {
  local: boolean;
  sender: Address;
  /** The $CLSR token of a staking deploy: a copy of the token has the same symbol, so its address counts. */
  token: Address | null;
  sent: number;
}): string {
  const what = run.token ? `deploy staking for the token ${run.token}` : "deploy";
  const start = run.sent ? `, go on at step ${run.sent}` : "";
  return `${run.local ? "rehearse: " : ""}${what} to 4663 from ${run.sender}${start}`;
}

export function confirm(phrase: string, ask: Io["ask"], why = "This cannot be undone."): void {
  if (ask(`${why} To go on, type: ${phrase}`)?.trim() !== phrase)
    throw new Error("not confirmed: nothing was sent");
}

/** Anvil describes itself here. No live chain does, and an empty answer does not count. */
export async function isAnvil(client: Pick<PublicClient, "request">): Promise<boolean> {
  try {
    const info: unknown = await client.request({ method: "anvil_nodeInfo" } as never);
    return typeof info === "object" && info !== null && "hardFork" in info;
  } catch {
    return false;
  }
}

const ONLY_UNLOCKED = "--unlocked works only on a local anvil node";
/** What stops a broadcast to the live chain before anybody is asked: it could not be traced or was not reviewed. */
export function liveProblem(
  signer: readonly string[],
  prediction: Prediction,
  repository: Pick<Repository, "changed" | "predictions">,
): string | null {
  if (signer.includes("--unlocked")) return ONLY_UNLOCKED;
  if (repository.predictions.length === 0)
    return "no contracts/deployments/4663.predicted.json: run bun run launch:predict, review it and commit it";
  const madeUp = predictionsProblem(repository.predictions);
  if (madeUp) return madeUp;
  if (!repository.predictions.some((reviewed) => samePrediction(reviewed, prediction)))
    return "contracts/deployments/4663.predicted.json is of other deployers than the manifest's";
  // The record of the main deploy may still wait for its commit when staking follows.
  const open = repository.changed
    .split("\n")
    .filter((line) => line && !/contracts\/deployments\/4663(-proposals)?\.json$/.test(line));
  return open.length
    ? `commit this before a broadcast, so that it can be traced:\n${open.join("\n")}`
    : null;
}

const differences = (found: readonly Mismatch[]): string =>
  found
    .map(
      ({ contract, what, expected, actual }) =>
        `${contract}: ${what}\n  this build and manifest  ${expected}\n  the chain                ${actual}`,
    )
    .join("\n");

/** Is the code that forge is about to send the compared build, with nothing but the libraries' addresses filled in? */
export function linkedProblems(
  names: readonly string[],
  libraries: ScriptRun["libraries"],
  plain: string,
  linked: string,
): string[] {
  return names.filter((name) => {
    const sent = readArtifact(name, linked).bytecode.object.replace(/^0x/, "").toLowerCase();
    return linkedCreation(readArtifact(name, plain), libraries) !== sent;
  });
}

/** Twice the gas of the simulation at today's price: posting the code to the parent chain costs more than forge sees. */
const FUNDS_MARGIN = 2n;
/** Refuses an account that would run dry on the way. */
export async function checkFunds(
  client: Pick<PublicClient, "getGasPrice" | "getBalance">,
  sender: Address,
  gas: bigint,
): Promise<void> {
  const [price, balance] = await Promise.all([
    client.getGasPrice(),
    client.getBalance({ address: sender }),
  ]);
  const needed = gas * price * FUNDS_MARGIN;
  if (balance < needed)
    throw new Error(
      `${sender} has ${formatEther(balance)} ETH; send it ${formatEther(needed - balance)} more, so that it does not run dry on the way`,
    );
}
/** The gas of the simulation that has just run, from forge's record of it. */
function simulatedGas(mode: Mode, script: ScriptRun["script"]): bigint {
  const path = join(broadcastFolder(mode), `${script}.s.sol/4663/dry-run/run-latest.json`);
  const { transactions } = JSON.parse(readFileSync(path, "utf8")) as {
    transactions: { transaction: { gas: Hex } }[];
  };
  return transactions.reduce((sum, { transaction }) => sum + BigInt(transaction.gas), 0n);
}

/** ERC-1967: where the USDG proxy keeps the address of its implementation. */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** The issuers can change what is behind these two at any time, so it is shown and not refused. */
async function outsideLines(client: PublicClient): Promise<string[]> {
  const word = await client.getStorageAt({
    address: PINNED.usdg.address,
    slot: IMPLEMENTATION_SLOT,
  });
  const usdg = getAddress(slice(word ?? "0x", 12, 32));
  const stock = await client.readContract({
    address: PINNED.beacon.address,
    abi: parseAbi(["function implementation() view returns (address)"]),
    functionName: "implementation",
  });
  const line = (what: string, now: Address, recorded: string) =>
    `${what}  ${now} ${isAddressEqual(now, recorded as Address) ? "(as recorded)" : `(CHANGED: ${recorded} was recorded)`}`;
  return [
    line("behind USDG  ", usdg, chainPins.usdg.implementation),
    line("behind stocks", stock, chainPins.beacon.implementation),
  ];
}

/** What the person who confirms must see: every value that cannot be changed afterwards. */
function summary(m: CompleteManifest, run: ScriptRun, prediction: Prediction, commit: string) {
  const { addresses: a } = prediction;
  const lines = [
    `commit         ${commit}`,
    `manifest       sha256 ${run.manifestHash.slice(2)}`,
    `sender         ${run.sender}`,
  ];
  if (run.script === "DeployStaking")
    return [...lines, `$CLSR          ${m.clsr.token}`, `ClsrStaking    ${a.staking}`];
  return [
    ...lines,
    `owner          ${m.multisigs.owner.address}`,
    `guardian       ${m.multisigs.guardian.address}`,
    `treasury       ${m.multisigs.treasury.address}`,
    `depositor      ${depositorOf(m)}${m.pool.depositor ? "" : " (the treasury)"}`,
    `deposits       closed for everybody else${m.pool.depositCap === "0" ? "" : `, until the owner opens them up to ${usdg(BigInt(m.pool.depositCap))}`}`,
    `staking from   ${m.clsr.stakingDeployer}`,
    `factory        ${a.factory}`,
    `timelock       ${a.timelock}`,
  ];
}

/** A multisig that has sent a transaction is no fresh one: the rest of the deploy would refuse it for good. */
const KEEP_STILL =
  "Send no transaction from any of the multisigs until the record is written: the deploy could not go on after it";

/** Simulates or sends one of the two deploys. Returns the path of the record, once everything is on the chain. */
export async function deploy(
  options: Options,
  io: Io,
  repository: Repository = readRepository(),
): Promise<string | null> {
  const { staking, goesOn, broadcast, signer } = options;
  const surroundings = environmentProblem(process.env, existsSync(join(CONTRACTS_DIR, ".env")));
  if (surroundings) throw new Error(surroundings);
  const misplaced = misplacedFiles(join(CONTRACTS_DIR, FILES.live));
  if (misplaced.length)
    throw new Error(
      `delete ${misplaced.join(", ")} from contracts/${FILES.live}: they come from a rehearsal or not from launch:batch, and somebody could sign them`,
    );
  const { manifest, hash } = readManifest(options.manifest);
  const url = process.env[manifest.chain.rpcEnv];
  if (!url) throw new Error(`${manifest.chain.rpcEnv} is not set`);
  const { deployer } = manifest;
  const { stakingDeployer, token } = manifest.clsr;
  if (staking && !token) throw new Error("clsr.token is null: $CLSR is not launched yet");

  const client = createPublicClient({ transport: http(url) });
  const chainId = await client.getChainId();
  if (chainId !== 4663) throw new Error(`the RPC is of chain ${chainId}, not 4663`);
  const mode: Mode = (await isAnvil(client)) ? "local" : "live";
  const prediction = predict(deployer, stakingDeployer);
  const { addresses } = prediction;
  const steps: DeployStep[] = staking
    ? stakingSteps(addresses, token as Address)
    : mainSteps(addresses, deployValues(manifest));
  const run: ScriptRun = {
    mode,
    script: staking ? "DeployStaking" : "DeployMainnet",
    sender: staking ? stakingDeployer : deployer,
    libraries: { PriorMath: addresses.priorMath, MarketSettlement: addresses.marketSettlement },
    manifestHash: hash,
    url,
  };

  // A transaction signed for a local node with this chain id is valid on the live chain too, with the rehearsal's values.
  if (broadcast && mode === "local" && signer.join() !== "--unlocked")
    throw new Error("a rehearsal is never signed with a real account: use --unlocked");
  const progress = await readProgress(client, run.sender, steps);
  const next = nextAction(progress, steps, { goesOn, staking });
  if (next || progress.state !== "sent") throw new Error(next ?? progress.state);
  const sent = progress.steps;
  const recordPath = mode === "local" ? LOCAL_DEPLOYED_PATH : repository.recordPath;
  // A rehearsal that starts anew has no use for the record of the one before.
  if (mode === "local" && !staking && sent === 0)
    for (const path of [recordPath, notedPath(recordPath)]) rmSync(path, { force: true });
  const recorded = existsSync(recordPath) ? readDeployment(recordPath) : null;
  if (recorded && !samePrediction(recorded, prediction))
    throw new Error(`${recordPath} is the record of another deploy: move it away`);
  if (staking && !recorded && (broadcast || goesOn))
    throw new Error(`${recordPath} is missing: the main deploy comes before the staking contract`);

  // This build must be the one that CI makes from the lockfile.
  const plain = buildFolder(mode, "plain");
  await buildPlain(mode, url, io.print);
  const other = hashProblems(codeHashes(plain), repository.codeHashes);
  if (other.length)
    throw new Error(
      `this build is not the one of contracts/deployments/code-hashes.json, which CI checks: ${other.join(", ")}. ` +
        "Run bun install --frozen-lockfile",
    );
  /**
   * Compares the opening `count` steps with what this build and manifest give, at one block: the code on the chain, and
   * the input of each transaction, which also holds the values that no getter shows.
   */
  const compare = async (count: number, block: bigint) => {
    const opening = steps.slice(0, count);
    const contracts = opening.flatMap(({ creates }) => creates ?? []);
    const found = await checkCode(client, contracts, addresses, plain, block);
    if (found.length)
      throw new Error(`the chain and this manifest disagree. Stop here:\n${differences(found)}`);
    const inputs = opening.map((step) => stepInput(step, run.libraries, plain));
    return findTransactions(client, run.sender, opening, inputs, block);
  };

  // A rehearsal's own transactions are always at hand, also on a copy of a chain whose node has no history.
  if (mode === "live") await checkHistory(client, run.sender);
  let transactions = await compare(sent, progress.block);
  if (!staking && sent < steps.length)
    for (const [role, { address }] of Object.entries(manifest.multisigs)) {
      const fault = await checkCreation(client, address);
      if (fault) throw new Error(`the ${role} multisig ${address}: ${fault}. Make a new one`);
    }
  writeInput(manifest, hash);
  // Every refusal, and every check on the result that these steps would have.
  if (!(await runScript(run, sent, null, io.print)))
    throw new Error("the simulation refused the deploy: nothing was sent");

  if (sent < steps.length) {
    const names = [...DEPLOYED_BY[run.script], run.script];
    const changed = linkedProblems(names, run.libraries, plain, buildFolder(mode, "linked"));
    if (changed.length) throw new Error(`forge would send other code for ${changed.join(", ")}`);
    if (!broadcast) {
      io.print("simulated only: nothing was sent");
      return null;
    }
    const problem =
      mode === "live"
        ? (liveProblem(signer, prediction, repository) ?? (await repository.ci()))
        : null;
    if (problem) throw new Error(problem);
    await checkFunds(client, run.sender, simulatedGas(mode, run.script));
    for (const line of summary(manifest, run, prediction, repository.commit)) io.print(line);
    for (const line of await outsideLines(client)) io.print(line);
    const { sender } = run;
    const phrase = { local: mode === "local", sender, token: staking ? token : null, sent };
    confirm(confirmation(phrase), io.ask);
    const ended = await runScript(run, sent, signer, io.print);
    // Forge's own word does not count: an answer can be lost on the way. The chain says what was sent. When forge is
    // content, all of it must show, and a node that is behind gets some time.
    const now = await readProgress(client, sender, steps, ended ? steps.length : 0);
    if (now.state !== "sent" || now.steps < steps.length) {
      const action =
        now.state === "sent" && now.steps === 0
          ? "nothing was sent. Put right what forge names above, and run the same command again"
          : nextAction(now, steps, { goesOn: false, staking });
      throw new Error(`the broadcast stopped: ${action}${staking ? "" : `\n${KEEP_STILL}`}`);
    }
    transactions = await compare(steps.length, now.block);
    if (!(await runScript(run, steps.length, null, io.print)))
      throw new Error("everything was sent, and a check on the result fails: do not go on");
  }

  // Everything is on the chain and checked.
  if (staking ? recorded?.staking : recorded) {
    io.print("this deploy is recorded already");
    return recordPath;
  }
  const [opening] = transactions;
  if (!opening) throw new Error("no transaction was found");
  const { commit } = repository;
  if (staking) {
    const codeHash = stakingCodeHash(token as Address, addresses.timelock, plain);
    const onChain = keccak256((await client.getCode({ address: addresses.staking })) ?? "0x");
    if (onChain !== codeHash) throw new Error(`ClsrStaking has the code hash ${onChain}`);
    const record: StakingRecord = {
      token: token as Address,
      codeHash,
      transaction: opening.hash,
      block: Number(opening.block),
      commit,
      manifestHash: hash,
    };
    writeJson(recordPath, { ...recorded, staking: record });
    io.print(`ClsrStaking is live. CLSR_STAKING_CODEHASH=${codeHash}`);
  } else {
    const hashes = Object.fromEntries(steps.map(({ key }, i) => [key, transactions[i]?.hash]));
    const { owner, guardian, treasury } = manifest.multisigs;
    const versionOf = async ({ address }: { address: Address }) =>
      (await readSafe(client, address)).version;
    const record: Deployment = {
      ...prediction,
      multisigs: { owner: owner.address, guardian: guardian.address, treasury: treasury.address },
      safeVersions: {
        owner: await versionOf(owner),
        guardian: await versionOf(guardian),
        treasury: await versionOf(treasury),
      },
      block: Number(opening.block),
      commit,
      manifestHash: hash,
      transactions: hashes as Record<Step, Hex>,
      staking: null,
    };
    writeJson(recordPath, record);
    io.print("deployed at the predicted addresses, with the code of this build");
    io.print("the record is written: the multisigs may be used now, the setup batch at once");
    if (token)
      io.print("next: bun run launch:deploy --staking --broadcast, from the staking deployer");
  }
  return recordPath;
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === "string") {
    complain(`${options}\n${USAGE}`);
    process.exitCode = 2;
  } else {
    try {
      const path = await deploy(options, { print: say, ask });
      if (path) say(`the record is ${path}`);
    } catch (e) {
      complain(errorText(e));
      process.exitCode = 1;
    }
  }
}
