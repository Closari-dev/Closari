// Every address of a mainnet deploy, from the two deployer addresses alone (M8 spec D19): an account's contract number n
// has a fixed address. contracts/script/DeployMainnet.s.sol sends its transactions in this order and refuses any other.
//
// Usage: bun run launch:predict [manifest] [--spare <address>]
//   writes contracts/deployments/4663.predicted.json, to be reviewed and committed. `--spare` is a second fresh account: a
//   transaction that fails uses its deployer up, and CI has then accepted the commit for the other one already.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Address, getAddress, getContractAddress, isAddress, isAddressEqual } from "viem";
import { type CompleteManifest, readManifest } from "./input.ts";

export const CONTRACTS_DIR = join(import.meta.dir, "../../contracts");
export const PREDICTED_PATH = join(CONTRACTS_DIR, "deployments/4663.predicted.json");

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
    writeJson(PREDICTED_PATH, all);
    console.log(JSON.stringify(all, null, 2));
    console.log("wrote contracts/deployments/4663.predicted.json");
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
