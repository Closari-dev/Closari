// The code hashes of everything a deploy puts on the chain, and of the two scripts that do it. GitHub's CI builds each commit
// from the lockfile and fails when contracts/deployments/code-hashes.json says anything else, so the file stands for a build
// that is not this computer's. launch:deploy compares its own build with the file before it sends anything.
//
// Usage: bun run launch:hashes --check     after `forge build`
//        bun run launch:hashes --write
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Abi, type Hex, keccak256, stringToHex } from "viem";
import { CONTRACTS_DIR, writeJson } from "./predict.ts";
import { complain, say } from "./terminal.ts";

export const HASHES_PATH = join(CONTRACTS_DIR, "deployments/code-hashes.json");
const BUILD = join(CONTRACTS_DIR, "out");

type Ref = { start: number; length: number };
type Links = Record<string, Record<string, Ref[]>>;
export type Artifact = {
  abi: Abi;
  bytecode: { object: string; linkReferences: Links };
  deployedBytecode: {
    object: string;
    linkReferences: Links;
    immutableReferences?: Record<string, Ref[]>;
  };
};

/** What the main deploy and the staking deploy create, and the script that creates it. */
export const DEPLOYED_BY = {
  DeployMainnet: [
    "PriorMath",
    "MarketSettlement",
    "LMSRMarket",
    "Timelock",
    "ExchangeCalendar",
    "StockViews",
    "StockView", // StockViews makes them, one for each stock
    "StockTokenAllowList",
    "HousePool",
    "FeeRouter",
    "SettlementOracle",
    "MarketFactory",
  ],
  DeployStaking: ["ClsrStaking"],
} as const;
export type Script = keyof typeof DEPLOYED_BY;
const isScript = (name: string): name is Script => name in DEPLOYED_BY;
const NAMES = Object.entries(DEPLOYED_BY).flatMap(([script, names]) => [...names, script]);

/** Where a forge build has the artefact of a contract. `out` is the build folder. */
export const artifactPath = (name: string, out = BUILD): string =>
  join(out, `${name}${isScript(name) ? ".s" : ""}.sol`, `${name}.json`);
export const readArtifact = (name: string, out = BUILD): Artifact =>
  JSON.parse(readFileSync(artifactPath(name, out), "utf8")) as Artifact;

export type CodeHashes = Record<string, { creation: Hex; runtime: Hex }>;
/**
 * The hashes are of the artefacts' text, in which a library's address is still a placeholder and an immutable still zero:
 * the same for every deployer.
 */
export function codeHashes(out = BUILD, names: readonly string[] = NAMES): CodeHashes {
  const hash = (object: string) => keccak256(stringToHex(object.replace(/^0x/, "")));
  return Object.fromEntries(
    names.map((name) => {
      const { bytecode, deployedBytecode } = readArtifact(name, out);
      return [name, { creation: hash(bytecode.object), runtime: hash(deployedBytecode.object) }];
    }),
  );
}

export const committedHashes = (): CodeHashes =>
  JSON.parse(readFileSync(HASHES_PATH, "utf8")) as CodeHashes;

/** What differs between a build and the committed hashes, by name. Both must have the same names. */
export function hashProblems(build: CodeHashes, committed: CodeHashes): string[] {
  const names = [...new Set([...Object.keys(build), ...Object.keys(committed)])];
  return names.flatMap((name) => {
    const [a, b] = [build[name], committed[name]];
    if (!a) return [`${name} is not in the build`];
    if (!b) return [`${name} is not in contracts/deployments/code-hashes.json`];
    return a.creation === b.creation && a.runtime === b.runtime ? [] : [`${name} has other code`];
  });
}

/** Creation code with the libraries' addresses filled in, as forge makes it with `--libraries`. */
export function linkedCreation(artifact: Artifact, libraries: Record<string, Hex>): string {
  let code = artifact.bytecode.object.replace(/^0x/, "");
  for (const byName of Object.values(artifact.bytecode.linkReferences))
    for (const [name, refs] of Object.entries(byName))
      for (const { start, length } of refs) {
        const address = libraries[name];
        if (!address) throw new Error(`no address for the library ${name}`);
        code = code.slice(0, 2 * start) + address.slice(2) + code.slice(2 * (start + length));
      }
  return code.toLowerCase();
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if ((command !== "--check" && command !== "--write") || rest.length) {
    complain("usage: bun run launch:hashes --check | --write");
    return 2;
  }
  const build = codeHashes();
  if (command === "--write") {
    writeJson(HASHES_PATH, build);
    say("wrote contracts/deployments/code-hashes.json");
    return 0;
  }
  const problems = hashProblems(build, committedHashes());
  if (problems.length === 0) {
    say(`the build has the ${Object.keys(build).length} committed code hashes`);
    return 0;
  }
  // CI prints the file as it must be: a build from the lockfile, on another computer than the author's.
  complain(`${problems.join("\n")}\nthis build gives:\n${JSON.stringify(build, null, 2)}`);
  return 1;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
