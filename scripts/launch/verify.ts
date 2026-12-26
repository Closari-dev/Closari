// Publishes the sources of the deployed contracts, so that everybody can read them next to the code (M8 spec §8.6).
//
//   bun run launch:verify [--manifest <path>]          builds every request, compiles it, and sends nothing
//   bun run launch:verify --send [--manifest <path>]   the same, and then publishes the sources
//
// The proof before anything is sent: each request is compiled on its own with the compiler that it names, and the result with
// the constructor's arguments has to be the creation code that the deploy sends, byte for byte. That build is the one of
// contracts/deployments/code-hashes.json, which CI checks.
//
// Sourcify serves Base and takes the sources without a key: that is the way of the launch. It passes a match on to Blockscout,
// Routescan and Etherscan by itself, to the last one only within a daily quota, so nobody can rely on Basescan showing it
// (docs.sourcify.dev, "external verifiers"). For Basescan itself a key of Etherscan is needed: with the manifest's
// chain.verification.explorerUrl (https://api.etherscan.io/v2/api?chainid=8453) and the variable of that key the sources go
// there as well. A market is a minimal proxy, which explorers know, so it leads to its implementation, LMSRMarket.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, keccak256 } from "viem";
import { CHAIN_ID } from "./chain.ts";
import { deployValues, viewContract } from "./code.ts";
import { type Deployment, git, readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH } from "./files.ts";
import { buildFolder, buildPlain } from "./forge.ts";
import { artifactPath, codeHashes, committedHashes, hashProblems } from "./hashes.ts";
import { type CompleteManifest, readManifest } from "./input.ts";
import { runCommand } from "./open.ts";
import { CONTRACTS_DIR, predict, sameAddresses } from "./predict.ts";
import { type DeployStep, mainSteps, stakingSteps, stepInput } from "./progress.ts";
import { viewAddresses } from "./stock-views.ts";
import { complain, oneLine, say } from "./terminal.ts";

const SOURCIFY = "https://sourcify.dev/server";
const CHAIN = CHAIN_ID;

type Settings = {
  remappings: string[];
  optimizer: { enabled: boolean; runs: number };
  evmVersion: string;
  metadata: Record<string, unknown>;
  libraries: Record<string, Record<string, Address>>;
  outputSelection?: unknown;
};
export type StandardInput = {
  language: "Solidity";
  sources: Record<string, { content: string }>;
  settings: Settings;
};
export type Request = {
  name: string;
  at: Address;
  /** `src/HousePool.sol:HousePool`. */
  identifier: string;
  compilerVersion: string;
  input: StandardInput;
  /** The constructor's arguments, encoded, without 0x. */
  args: string;
  /** What the deploy sends to create it. */
  creation: Hex;
  /** Null before the deploy, and for a view. */
  transaction: Hex | null;
  /** A view is made by a contract: no transaction has its creation code, so only the code on the chain can match. */
  isMadeByContract: boolean;
};
type Metadata = {
  compiler: { version: string };
  settings: Omit<Settings, "libraries"> & { compilationTarget: Record<string, string> };
  sources: Record<string, { keccak256: Hex }>;
};

/** Packages lie outside contracts/, and a path that leads out of the project is no name to publish. */
const published = (path: string): string => path.replace(/^\.\.\/node_modules\//, "lib/");

/** The request for one contract: its own sources and settings, and nothing else of this repository. */
export function requestFor(
  step: DeployStep,
  libraries: Record<string, Address>,
  out: string,
  transaction: Hex | null,
): Request {
  const { creates } = step;
  if (!creates) throw new Error(`${step.key} creates no contract`);
  const { name, at } = creates;
  const artifact = JSON.parse(readFileSync(artifactPath(name, out), "utf8")) as {
    metadata: Metadata;
    bytecode: { object: string; linkReferences: Record<string, Record<string, unknown>> };
  };
  const { compiler, settings, sources } = artifact.metadata;
  const [[file, contract]] = Object.entries(settings.compilationTarget) as [[string, string]];
  if (contract !== name) throw new Error(`the build of ${name} is one of ${contract}`);
  const linked: Settings["libraries"] = {};
  for (const [path, names] of Object.entries(artifact.bytecode.linkReferences))
    for (const library of Object.keys(names)) {
      const address = libraries[library];
      if (!address)
        throw new Error(`${name} needs the library ${library}, whose address is not known`);
      linked[published(path)] = { ...linked[published(path)], [library]: address };
    }
  const input: StandardInput = {
    language: "Solidity",
    sources: Object.fromEntries(
      Object.entries(sources).map(([path, { keccak256: hash }]) => {
        const content = readFileSync(join(CONTRACTS_DIR, path), "utf8");
        if (keccak256(new TextEncoder().encode(content)) !== hash)
          throw new Error(`${path} was changed after the build`);
        return [published(path), { content }];
      }),
    ),
    settings: {
      remappings: settings.remappings
        .map((r) => r.replace("=../node_modules/", "=lib/"))
        .filter((r) =>
          Object.keys(sources).some((s) => published(s).startsWith(r.split("=")[1] as string)),
        ),
      ...{ optimizer: settings.optimizer, evmVersion: settings.evmVersion },
      ...{ metadata: settings.metadata, libraries: linked },
    },
  };
  const creation = stepInput(step, libraries, out);
  const own = artifact.bytecode.object.replace(/^0x/, "").length;
  return {
    ...{ name, at, identifier: `${published(file)}:${name}`, compilerVersion: compiler.version },
    ...{ input, args: creation.slice(2 + own), creation, transaction },
    isMadeByContract: name === "StockView",
  };
}

/** Every contract that this deploy has made, or will make when there is no record yet. */
export function requestsOf(m: CompleteManifest, record: Deployment | null, out: string): Request[] {
  const prediction = predict(m.deployer, m.clsr.stakingDeployer);
  if (record && !sameAddresses(record, prediction))
    throw new Error("the record is of another deploy than this manifest's");
  const { addresses: a } = prediction;
  const libraries = { PriorMath: a.priorMath, MarketSettlement: a.marketSettlement };
  const main = mainSteps(a, deployValues(m), out)
    .filter(({ creates }) => creates !== null)
    .map((step) =>
      requestFor(
        ...([step, libraries, out] as const),
        record?.transactions[step.key as keyof Deployment["transactions"]] ?? null,
      ),
    );
  const made = viewAddresses(a.stockViews, m, out);
  const views = Object.entries(m.assets).map(([ticker, { token }]) => {
    const at = record?.views[ticker] ?? (made[ticker] as Address);
    const step = { key: ticker, creates: viewContract(at, a.stockViews, token), call: null };
    return requestFor(step, libraries, out, null);
  });
  if (!record?.staking) return [...main, ...views];
  const { token, transaction } = record.staking;
  return [
    ...main,
    ...views,
    ...stakingSteps(a, token).map((s) => requestFor(s, libraries, out, transaction)),
  ];
}

// ------------------------------------------------------------------------------------------------ the proof, without sending

/** The compiler that forge has used: it keeps each version in its own folder. */
export function findSolc(version: string): string {
  const short = version.split("+")[0] as string;
  const homes = [
    join(homedir(), ".svm"),
    join(homedir(), ".local/share/svm"),
    join(process.env.APPDATA ?? homedir(), "svm"),
    join(homedir(), "Library/Application Support/svm"),
  ];
  for (const home of homes) {
    const folder = join(home, short);
    if (!existsSync(folder)) continue;
    const file = readdirSync(folder).find((name) => name.startsWith("solc-"));
    if (file) return join(folder, file);
  }
  throw new Error(`the compiler ${short} is not on this computer: run forge build once`);
}

/** Compiles a request on its own. Null when it gives what the deploy sends, and otherwise what is wrong. */
export function compileProblem(request: Request, solc: string): string | null {
  const [path, name] = request.identifier.split(":") as [string, string];
  const outputSelection = { [path]: { [name]: ["evm.bytecode.object"] } };
  const input = { ...request.input, settings: { ...request.input.settings, outputSelection } };
  const p = Bun.spawnSync([solc, "--standard-json"], { stdin: Buffer.from(JSON.stringify(input)) });
  const output = JSON.parse(p.stdout.toString() || "{}") as {
    errors?: { severity: string; formattedMessage: string }[];
    contracts?: Record<string, Record<string, { evm: { bytecode: { object: string } } }>>;
  };
  const error = output.errors?.find(({ severity }) => severity === "error");
  if (error) return `it does not compile: ${error.formattedMessage.split("\n")[0]}`;
  const made = output.contracts?.[path]?.[name]?.evm.bytecode.object;
  if (!made) return "the compiler gives no code for it";
  return `0x${made}${request.args}` === request.creation
    ? null
    : "it compiles to other code than the deploy sends";
}

/**
 * The code does not show a comment, so the compiler's proof says nothing about them: what is sent has to be what everybody can
 * read in the commit of the deploy. The records of the deploy came later, and are no sources.
 */
export function sourcesProblem(
  commits: readonly string[],
  run: (...args: string[]) => string = git,
): string | null {
  const back = "Publish from a clean checkout of the commit that added the deploy's record";
  if (run("status", "--porcelain") !== "") return `files are changed or not committed. ${back}`;
  for (const commit of commits) {
    if (!/^[0-9a-f]{40}$/.test(commit)) return "the record of the deploy names no commit";
    const paths = ["contracts", "bun.lock", ":(exclude)contracts/deployments"];
    let changed: string;
    try {
      changed = run("diff", "--name-only", commit, "HEAD", "--", ...paths);
    } catch {
      return `this checkout does not have the commit of the deploy, ${commit}: fetch it`;
    }
    if (changed !== "")
      return `contracts/ is not as in the commit of the deploy, ${commit}: ${changed.split("\n").slice(0, 3).join(", ")}. ${back}`;
  }
  return null;
}

// --------------------------------------------------------------------------------------------------------------- the services

export type Http = (url: string, init?: RequestInit) => Promise<Response>;
type Service = {
  name: string;
  /** What it says of a contract: null when the sources are there. */
  publish: (request: Request) => Promise<string | null>;
};
/** How often and how long a service is asked for the result of a request. */
export type Patience = { tries: number; waitMs: number };
const PATIENCE: Patience = { tries: 40, waitMs: 3_000 };
const HTTP: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });

/**
 * Sourcify compiles the sources itself and compares with the chain. Without a metadata hash in our code (`bytecode_hash`) it
 * may say "match" where it could not say "exact_match": both the creation and the runtime code are the same then.
 */
export function sourcify(http: Http = HTTP, { tries, waitMs }: Patience = PATIENCE): Service {
  const matched = async ({ at, input, isMadeByContract }: Request): Promise<string | null> => {
    const fields = "creationMatch,runtimeMatch,sources";
    const response = await http(`${SOURCIFY}/v2/contract/${CHAIN}/${at}?fields=${fields}`);
    if (response.status === 404) return "it does not know the contract";
    if (!response.ok) return `it answers ${response.status}`;
    const found = (await response.json()) as Record<"creationMatch" | "runtimeMatch", unknown> & {
      sources?: Record<string, { content?: string }> | null;
    };
    const open = (["creationMatch", "runtimeMatch"] as const).filter(
      (k) =>
        !(isMadeByContract && k === "creationMatch") && !/^(exact_)?match$/.test(String(found[k])),
    );
    if (open.length) return `the sources are there, but it reports no ${open.join(" and no ")}`;
    // Comments and names of files change no code, so somebody else can have published other sources that match as well.
    const theirs = found.sources ?? {};
    const other = [...new Set([...Object.keys(input.sources), ...Object.keys(theirs)])].filter(
      (path) => theirs[path]?.content !== input.sources[path]?.content,
    );
    const more = other.length > 3 ? ` and ${other.length - 3} more` : "";
    return other.length
      ? `IT HAS OTHER SOURCES for this address than ours: ${other.slice(0, 3).map(oneLine).join(", ")}${more}. Look at them: somebody else may have published them`
      : null;
  };
  return {
    name: "Sourcify",
    publish: async (request) => {
      const before = await matched(request);
      if (before === null || before.startsWith("IT HAS OTHER SOURCES")) return before;
      const { input, compilerVersion, identifier, transaction } = request;
      const sent = await http(`${SOURCIFY}/v2/verify/${CHAIN}/${request.at}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...{ stdJsonInput: input, compilerVersion, contractIdentifier: identifier },
          ...(transaction ? { creationTransactionHash: transaction } : {}),
        }),
      });
      const body = (await sent.json().catch(() => ({}))) as {
        verificationId?: string;
        message?: string;
      };
      if (!sent.ok || !body.verificationId)
        return `it answers ${sent.status}: ${body.message ?? "no reason"}`;
      for (let i = 0; i < tries; i++) {
        await Bun.sleep(waitMs);
        const answer = await http(`${SOURCIFY}/v2/verify/${body.verificationId}`);
        if (!answer.ok) continue;
        const job = (await answer.json()) as {
          isJobCompleted: boolean;
          error?: { customCode: string; message: string } | null;
        };
        if (!job.isJobCompleted) continue;
        return job.error ? `${job.error.customCode}: ${job.error.message}` : matched(request);
      }
      return "it has not answered yet: run the command again in some minutes";
    },
  };
}

/** Etherscan's numbers for licences, which Blockscout uses too. */
const LICENCES: Record<string, string> = { MIT: "3", "BUSL-1.1": "14" };
/** Blockscout's interface in the style of Etherscan. Its key stands in the URL, so no message has the URL. */
export function explorer(
  api: string,
  key: string,
  http: Http = HTTP,
  { tries, waitMs }: Patience = PATIENCE,
): Service {
  const url = (action: string, more: Record<string, string> = {}) => {
    const to = new URL(api);
    const query = { chain_id: String(CHAIN), module: "contract", action, ...more, apikey: key };
    for (const [name, value] of Object.entries(query)) to.searchParams.set(name, value);
    return to.toString();
  };
  const ask = async (
    to: string,
    init?: RequestInit,
  ): Promise<{ status: number; result: string }> => {
    const response = await http(to, init).catch(() => null);
    if (!response) return { status: 0, result: "no answer" };
    const body = (await response.json().catch(() => ({}))) as {
      result?: unknown;
      message?: unknown;
    };
    const result = String(body.result ?? body.message ?? "").replaceAll(key, "<key>");
    return { status: response.status, result };
  };
  return {
    name: "the explorer",
    publish: async (request) => {
      const { input, identifier, compilerVersion, args, at } = request;
      const file = identifier.split(":")[0] as string;
      const spdx = /SPDX-License-Identifier: (\S+)/.exec(input.sources[file]?.content ?? "")?.[1];
      const form = new URLSearchParams({
        ...{
          contractaddress: at,
          contractname: identifier,
          compilerversion: `v${compilerVersion}`,
        },
        ...{ codeformat: "solidity-standard-json-input", sourceCode: JSON.stringify(input) },
        ...{ constructorArguments: args, autodetectConstructorArguments: "false" },
        licenseType: LICENCES[spdx ?? ""] ?? "1",
      });
      const sent = await ask(url("verifysourcecode"), { method: "POST", body: form });
      if (/already verified/i.test(sent.result)) return null;
      if (sent.status !== 200 || !/^[0-9a-zA-Z]{8,}$/.test(sent.result))
        return `it answers ${sent.status}: ${sent.result || "no reason"}`;
      for (let i = 0; i < tries; i++) {
        await Bun.sleep(waitMs);
        const { result } = await ask(url("checkverifystatus", { guid: sent.result }));
        if (/^pass|already verified/i.test(result)) return null;
        if (/^fail/i.test(result)) return result;
      }
      return "it has not answered yet: run the command again in some minutes";
    },
  };
}

/** Publishes one after the other. A refusal concerns its contract and its service only. */
export async function publishAll(
  requests: readonly Request[],
  services: readonly Service[],
  print: (line: string) => void,
): Promise<number> {
  let open = 0;
  for (const { name, publish } of services)
    for (const request of requests) {
      const problem = await publish(request).catch(() => "no answer");
      if (problem) open++;
      print(
        `${problem ? "NOT YET" : "ok     "} ${name}: ${request.name} ${request.at}${problem ? `: ${problem}` : ""}`,
      );
    }
  return open;
}

// --------------------------------------------------------------------------------------------------------------- the command

const USAGE = "usage: bun run launch:verify [--send] [--manifest <path>]";
export function parseVerify(
  argv: readonly string[],
): { send: boolean; manifest: string | undefined } | string {
  const rest = argv.filter((arg) => arg !== "--send");
  const [option, manifest, ...more] = rest;
  if (argv.length - rest.length > 1 || more.length) return USAGE;
  if (option !== undefined && (option !== "--manifest" || !manifest)) return USAGE;
  return { send: argv.includes("--send"), manifest };
}

if (import.meta.main) {
  const parsed = parseVerify(process.argv.slice(2));
  if (typeof parsed === "string") {
    complain(parsed);
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const { manifest: m } = readManifest(parsed.manifest);
      // A rehearsal names its own record, and nothing of a rehearsal is ever published.
      const file = process.env.DEPLOYMENT_FILE;
      const path = file ? join(CONTRACTS_DIR, file) : DEPLOYED_PATH;
      const record = existsSync(path) ? readDeployment(path) : null;
      if (parsed.send && (file || !record))
        throw new Error(
          "the sources are published after the deploy: there is no record of one yet",
        );
      if (parsed.send && record) {
        const commits = [record.commit, ...(record.staking ? [record.staking.commit] : [])];
        const problem = sourcesProblem(commits);
        if (problem) throw new Error(`nothing is sent: ${problem}`);
      }
      await buildPlain(file ? "local" : "live", "http://127.0.0.1", () => {});
      const out = buildFolder(file ? "local" : "live", "plain");
      const other = hashProblems(codeHashes(out), committedHashes());
      if (other.length) throw new Error(`this build is not the committed one: ${other.join(", ")}`);
      const requests = requestsOf(m, record, out);
      let wrong = 0;
      for (const request of requests) {
        const problem = compileProblem(request, findSolc(request.compilerVersion));
        if (problem) wrong++;
        const count = Object.keys(request.input.sources).length;
        say(
          `${problem ? "WRONG" : "ok   "} ${request.identifier} at ${request.at}: ${problem ?? `${count} sources give the code that the deploy sends`}`,
        );
      }
      if (wrong) throw new Error("nothing is sent: a request does not give the deployed code");
      if (!parsed.send) {
        say(
          `${requests.length} requests are right. Nothing was sent; --send publishes the sources after the deploy`,
        );
        return true;
      }
      const { explorerUrl, explorerApiKeyEnv } = m.chain.verification;
      const key = explorerApiKeyEnv ? process.env[explorerApiKeyEnv] : undefined;
      if (explorerUrl && !key)
        say(`NOTICE: ${explorerApiKeyEnv} is not set, so the sources go to Sourcify only`);
      const services = [sourcify(), ...(explorerUrl && key ? [explorer(explorerUrl, key)] : [])];
      const open = await publishAll(requests, services, say);
      say(
        open
          ? `${open} are open. Nothing waits for this: run the same command again later`
          : `the sources are published: https://repo.sourcify.dev/${CHAIN}/${requests.at(-1)?.at}`,
      );
      return open === 0;
    });
}
