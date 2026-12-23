// Every address of a mainnet deploy, from the two deployer addresses alone (M8 spec D19): an account's contract number n
// has a fixed address. contracts/script/DeployMainnet.s.sol sends its transactions in this order and refuses any other.
//
// Usage: bun run launch:predict [manifest] [--spare <address>]
//   writes contracts/deployments/4663.predicted.json, to be reviewed and committed. `--spare` is a second fresh account: a
//   transaction that fails uses its deployer up, and CI has then accepted the commit for the other one already.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { type Address, getAddress, getContractAddress, isAddress, isAddressEqual } from "viem";
import { type CompleteManifest, readManifest } from "./input.ts";
import { complain, errorText, say } from "./terminal.ts";

export const CONTRACTS_DIR = join(import.meta.dir, "../../contracts");
export const PREDICTED_PATH = join(CONTRACTS_DIR, "deployments/4663.predicted.json");
const LOCAL_PREDICTED_PATH = join(CONTRACTS_DIR, "deployments/local/4663.predicted.json");
/**
 * Where launch:predict writes. A rehearsal says with DEPLOYMENT_FILE that its record is the local one, and its prediction then
 * lies beside that, in a folder that git ignores. Nothing else moves it.
 */
export const predictedPath = (env: Record<string, string | undefined>): string =>
  env.DEPLOYMENT_FILE === "deployments/local/4663.json" ? LOCAL_PREDICTED_PATH : PREDICTED_PATH;

/** One byte, twenty times: an account that a test or a rehearsal has made up. Nobody has its key. */
export const isMadeUp = (account: string): boolean => /^0x([0-9a-f]{2})\1{19}$/i.test(account);
/** What is wrong with the committed predictions, whoever's manifest it is; null when nothing is. */
export function predictionsProblem(all: readonly Prediction[]): string | null {
  const made = all.flatMap((p) => [p.deployer, p.stakingDeployer]).filter(isMadeUp);
  return made.length
    ? `contracts/deployments/4663.predicted.json is of a rehearsal, with the made-up account ${made[0]}: remove it`
    : null;
}

/** The deployer's transactions: the index is the nonce. All but `timelockInitialize` create a contract. */
export const STEPS = [
  "priorMath",
  "marketSettlement",
  "marketImpl",
  "timelock",
  "timelockInitialize",
  "calendar",
  "allowList",
  "pool",
  "router",
  "oracle",
  "factory",
] as const;
export type Step = (typeof STEPS)[number];
export type Created = Exclude<Step, "timelockInitialize">;
/** `staking` is the contract that the staking deployer creates at nonce 0, now or later. */
export type Addresses = Record<Created | "staking", Address>;
export type Prediction = {
  chainId: 4663;
  deployer: Address;
  stakingDeployer: Address;
  addresses: Addresses;
};

export const isCreated = (step: Step): step is Created => step !== "timelockInitialize";

export function predict(deployer: Address, stakingDeployer: Address): Prediction {
  const at = (from: Address, nonce: number) => getContractAddress({ from, nonce: BigInt(nonce) });
  const created = STEPS.map((step, nonce) => [step, at(deployer, nonce)] as const);
  return {
    chainId: 4663,
    deployer,
    stakingDeployer,
    addresses: {
      ...(Object.fromEntries(created.filter(([step]) => isCreated(step))) as Record<
        Created,
        Address
      >),
      staking: at(stakingDeployer, 0),
    },
  };
}

const lower = (v: unknown): string => JSON.stringify(v).toLowerCase();
/** Compares every field by value: the order of keys and the case of an address do not matter. */
export function samePrediction(a: Prediction, b: Prediction): boolean {
  const plain = (p: Prediction) =>
    lower([
      p.chainId,
      p.deployer,
      p.stakingDeployer,
      Object.entries(p.addresses).sort(([x], [y]) => (x < y ? -1 : 1)),
    ]);
  return plain(a) === plain(b);
}

/** The reviewed predictions: of the deployer, and of a spare one. */
export const readPredictions = (path = PREDICTED_PATH): Prediction[] =>
  JSON.parse(readFileSync(path, "utf8")) as Prediction[];

/** The predictions of the manifest's deployer and of a spare one, which is no account of the manifest. */
export function predictions(m: CompleteManifest, spare: string | undefined): Prediction[] {
  const { stakingDeployer } = m.clsr;
  const main = predict(m.deployer, stakingDeployer);
  if (spare === undefined) return [main];
  if (!isAddress(spare)) throw new Error("--spare takes the address of a fresh account");
  const taken = [
    ...[m.deployer, stakingDeployer],
    ...Object.values(m.multisigs).flatMap((s) => [s.address, ...s.owners]),
  ];
  if (taken.some((account) => isAddressEqual(account, spare)))
    throw new Error("the spare deployer is an account of the manifest: take a fresh one");
  return [main, predict(getAddress(spare), stakingDeployer)];
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const at = argv.indexOf("--spare");
    const [, spare = ""] = at < 0 ? [] : argv.splice(at, 2);
    const { manifest } = readManifest(argv[0]);
    const all = predictions(manifest, at < 0 ? undefined : spare);
    const path = predictedPath(process.env);
    writeJson(path, all);
    say(JSON.stringify(all, null, 2));
    say(`wrote contracts/${relative(CONTRACTS_DIR, path).replaceAll("\\", "/")}`);
  } catch (e) {
    complain(errorText(e));
    process.exitCode = 1;
  }
}
