// The mainnet deploy, from the launch manifest to contracts/deployments/8453.json (M8 spec §8.2). Without --broadcast it only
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
  type Hex,
  keccak256,
  type PublicClient,
} from "viem";
import { CHAIN_ID, CHAIN_NAME, checkChain, dataFee, TRANSACTION_GAS } from "./chain.ts";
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
import { type CompleteManifest, readManifest, writeInput } from "./input.ts";
import { liveProblem as runOnChain } from "./live.ts";
import { depositorOf } from "./manifest.ts";
import { type Outside, outsideFindings, outsideLines, outsideProblem } from "./outside.ts";
import { paced, patient } from "./pace.ts";
import { usdc } from "./pool.ts";
import {
  CONTRACTS_DIR,
  PREDICTED_PATH,
  type Prediction,
  predict,
  predictionsProblem,
  readPredictions,
  type Step,
  sameAddresses,
  samePrediction,
  type Views,
  writeJson,
} from "./predict.ts";
import {
  checkHistory,
  checkWaiting,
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
import { viewAddresses } from "./stock-views.ts";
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
const TOKEN_IN_EVENTS =
  "the address in `views`, not Coinbase's token; StockView.token() at that address names it";
/** Whoever signs a file of launch:batch. */
export type Role = "owner" | "guardian" | "treasury";
export type Deployment = Prediction & {
  /** Where launch:views makes the view of each stock, after the deploy and before the setup. */
  views: Views;
  /** For whoever reads the record without this repository: what our events and calls name "token". */
  tokenInEvents: typeof TOKEN_IN_EVENTS;
  /** Views that another one has replaced, by ticker, the oldest first: days that were listed with them keep them. */
  formerViews?: Readonly<Record<string, readonly Address[]>>;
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
  /** What the contracts build on, as the chain has it now. */
  outside: (client: PublicClient, m: CompleteManifest) => Promise<Outside[]>;
  /** The whole launch on the real chain's state, without a transaction: null when it goes through. */
  probe: typeof runOnChain;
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
    outside: outsideFindings,
    probe: runOnChain,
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
  return `${run.local ? "rehearse: " : ""}${what} to ${CHAIN_ID} from ${run.sender}${start}`;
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
/**
 * A transaction signed for a local node with this chain id is valid on the live chain too, with the rehearsal's values. So a
 * rehearsal takes no real account, and the live chain takes nothing else.
 */
export function signerProblem(mode: Mode, signer: readonly string[]): string | null {
  if (mode === "live") return signer.includes("--unlocked") ? ONLY_UNLOCKED : null;
  return signer.join() === "--unlocked"
    ? null
    : "a rehearsal is never signed with a real account: use --unlocked";
}
/** What stops a broadcast to the live chain before anybody is asked: it could not be traced or was not reviewed. */
export function liveProblem(
  signer: readonly string[],
  prediction: Prediction,
  repository: Pick<Repository, "changed" | "predictions">,
): string | null {
  const refused = signerProblem("live", signer);
  if (refused) return refused;
  if (repository.predictions.length === 0)
    return "no contracts/deployments/8453.predicted.json: run bun run launch:predict, review it and commit it";
  const madeUp = predictionsProblem(repository.predictions);
  if (madeUp) return madeUp;
  if (!repository.predictions.some((reviewed) => samePrediction(reviewed, prediction)))
    return repository.predictions.some((reviewed) => sameAddresses(reviewed, prediction))
      ? "contracts/deployments/8453.predicted.json has other views of the stocks than this build and manifest give: run bun run launch:predict, review it and commit it"
      : "contracts/deployments/8453.predicted.json is of other deployers than the manifest's";
  const hashes = repository.predictions
    .filter((reviewed) => samePrediction(reviewed, prediction))
    .map((reviewed) => reviewed.manifestSha256);
  const { manifestSha256: own } = prediction;
  if (own && !hashes.includes(own))
    return `this is not the manifest that was reviewed with the addresses. Its sha256 is ${own}, and contracts/deployments/8453.predicted.json has ${hashes[0] ?? "none"}. Take that file, or run bun run launch:predict, review it and commit it`;
  // The record of the main deploy may still wait for its commit when staking follows.
  const open = repository.changed
    .split("\n")
    .filter((line) => line && !/contracts\/deployments\/8453(-proposals)?\.json$/.test(line));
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

/** The gas price can double within minutes, and so can the price of posting to Ethereum. */
const FUNDS_MARGIN = 2n;
/** Refuses an account that would run dry on the way: the gas, and what Base takes for posting the data to Ethereum. */
export async function checkFunds(
  client: Pick<PublicClient, "getGasPrice" | "getBalance" | "getCode" | "readContract">,
  sender: Address,
  { gas, data }: Pick<Simulated, "gas" | "data">,
): Promise<void> {
  const [price, balance, posting] = await Promise.all([
    client.getGasPrice(),
    client.getBalance({ address: sender }),
    dataFee(client, data),
  ]);
  const needed = (gas * price + posting) * FUNDS_MARGIN;
  if (balance < needed)
    throw new Error(
      `${sender} has ${formatEther(balance)} ETH; send it ${formatEther(needed - balance)} more, so that it does not run dry on the way`,
    );
}
type Simulated = {
  gas: bigint;
  /** The gas of the largest transaction. */
  most: bigint;
  data: Hex[];
};
/** The transactions of the simulation that has just run, from forge's record of it. */
function simulatedCost(mode: Mode, script: ScriptRun["script"]): Simulated {
  const path = join(broadcastFolder(mode), `${script}.s.sol/${CHAIN_ID}/dry-run/run-latest.json`);
  const { transactions } = JSON.parse(readFileSync(path, "utf8")) as {
    transactions: { transaction: { gas: Hex; input: Hex } }[];
  };
  const each = transactions.map(({ transaction }) => BigInt(transaction.gas));
  return {
    gas: each.reduce((sum, gas) => sum + gas, 0n),
    most: each.reduce((most, gas) => (gas > most ? gas : most), 0n),
    data: transactions.map(({ transaction }) => transaction.input),
  };
}

/** What the person who confirms must see: every value that cannot be changed afterwards. */
function summary(m: CompleteManifest, run: ScriptRun, prediction: Prediction, commit: string) {
  const { addresses: a } = prediction;
  const lines = [
    `chain          ${CHAIN_NAME} (${CHAIN_ID})`,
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
    `deposits       closed for everybody else${m.pool.depositCap === "0" ? "" : `, until the owner opens them up to ${usdc(BigInt(m.pool.depositCap))}`}`,
    `staking from   ${m.clsr.stakingDeployer}`,
    `factory        ${a.factory}`,
    `timelock       ${a.timelock}`,
    ...Object.entries(m.assets).map(
      ([ticker, { token }]) => `${ticker.padEnd(14)} the token ${token}`,
    ),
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
  const asked = process.env[manifest.chain.rpcEnv];
  if (!asked) throw new Error(`${manifest.chain.rpcEnv} is not set`);
  // Forge gets the same address: one pace for the whole command.
  const url = paced(asked);
  const { deployer } = manifest;
  const { stakingDeployer, token } = manifest.clsr;
  if (staking && !token) throw new Error("clsr.token is null: $CLSR is not launched yet");

  const client = createPublicClient({ transport: patient(url) }) as PublicClient;
  await checkChain(client);
  const mode: Mode = (await isAnvil(client)) ? "local" : "live";
  const refused = broadcast ? signerProblem(mode, signer) : null;
  if (refused) throw new Error(refused);

  // This build must be the one that CI makes from the lockfile.
  const plain = buildFolder(mode, "plain");
  await buildPlain(mode, url, io.print);
  const other = hashProblems(codeHashes(plain), repository.codeHashes);
  if (other.length)
    throw new Error(
      `this build is not the one of contracts/deployments/code-hashes.json, which CI checks: ${other.join(", ")}. ` +
        "Run bun install --frozen-lockfile",
    );
  const { addresses, ...accounts } = predict(deployer, stakingDeployer);
  const views = viewAddresses(addresses.stockViews, manifest, plain);
  const prediction = { ...accounts, addresses, views };
  const steps: DeployStep[] = staking
    ? stakingSteps(addresses, token as Address)
    : mainSteps(addresses, deployValues(manifest), plain);
  const run: ScriptRun = {
    mode,
    script: staking ? "DeployStaking" : "DeployMainnet",
    sender: staking ? stakingDeployer : deployer,
    libraries: { PriorMath: addresses.priorMath, MarketSettlement: addresses.marketSettlement },
    manifestHash: hash,
    url,
  };

  const progress = await readProgress(client, run.sender, steps);
  const next = nextAction(progress, steps, { goesOn, staking });
  if (next || progress.state !== "sent") throw new Error(next ?? progress.state);
  const sent = progress.steps;
  const recordPath = mode === "local" ? LOCAL_DEPLOYED_PATH : repository.recordPath;
  // A rehearsal that starts anew has no use for the record of the one before.
  if (mode === "local" && !staking && sent === 0)
    for (const path of [recordPath, notedPath(recordPath)]) rmSync(path, { force: true });
  const recorded = existsSync(recordPath) ? readDeployment(recordPath) : null;
  if (recorded && !sameAddresses(recorded, prediction))
    throw new Error(`${recordPath} is the record of another deploy: move it away`);
  if (staking && !recorded && (broadcast || goesOn))
    throw new Error(`${recordPath} is missing: the main deploy comes before the staking contract`);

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
  if (broadcast) await checkWaiting(client);
  let transactions = await compare(sent, progress.block);
  if (!staking && sent < steps.length)
    for (const [role, { address }] of Object.entries(manifest.multisigs)) {
      const fault = await checkCreation(client, address);
      if (fault) throw new Error(`the ${role} multisig ${address}: ${fault}. Make a new one`);
    }
  if (!staking && sent < steps.length) {
    // The stock tokens and their factory are software of the chain: a copy of it on this computer has none of them.
    if (mode === "live") {
      const found = await repository.outside(client, manifest);
      for (const line of outsideLines(found)) io.print(line);
      const problem = outsideProblem(found);
      if (problem)
        throw new Error(`what the contracts build on is not as it was reviewed: ${problem}`);
    } else
      io.print(
        "not checked on a local node: the stock tokens, their factory and Coinbase's registry (launch:outside does it on the real chain)",
      );
  }
  writeInput(manifest, hash);
  // Every refusal, and every check on the result that these steps would have.
  if (!(await runScript(run, sent, null, io.print)))
    throw new Error("the simulation refused the deploy: nothing was sent");

  if (sent < steps.length) {
    const names = [...DEPLOYED_BY[run.script], run.script];
    const changed = linkedProblems(names, run.libraries, plain, buildFolder(mode, "linked"));
    if (changed.length) throw new Error(`forge would send other code for ${changed.join(", ")}`);
    const shown = summary(manifest, run, prediction, repository.commit);
    if (!broadcast) {
      // The last quiet moment to compare what can never be changed again.
      for (const line of shown) io.print(line);
      io.print("simulated only: nothing was sent");
      return null;
    }
    // The staking contract comes later, with a manifest that has $CLSR.
    const reviewed = { ...prediction, manifestSha256: hash.slice(2) };
    const problem =
      mode === "live"
        ? (liveProblem(signer, staking ? prediction : reviewed, repository) ??
          (await repository.ci()))
        : null;
    if (problem) throw new Error(problem);
    if (mode === "live" && !staking) {
      const fault = await repository.probe(url, manifest, plain);
      if (fault)
        throw new Error(`the launch does not go through on the chain as it is now: ${fault}`);
      io.print(
        "the whole launch went through on the real chain's state, in a call that sends nothing",
      );
    }
    const cost = simulatedCost(mode, run.script);
    if (cost.most > TRANSACTION_GAS)
      throw new Error(
        `a transaction needs ${cost.most} gas, and Base takes ${TRANSACTION_GAS} at most`,
      );
    await checkFunds(client, run.sender, cost);
    for (const line of shown) io.print(line);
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
      tokenInEvents: TOKEN_IN_EVENTS,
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
    io.print("the record is written: the multisigs may be used now");
    io.print(
      "next: bun run launch:views --broadcast, from the same deployer. Then the setup batch",
    );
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
