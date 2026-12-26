// Is the code on the chain the code of this repository (plan L8)? For each deployed contract, the runtime code that this
// build must give at that address, with library addresses and immutables filled in, is compared byte by byte with the
// chain's. Each immutable is then read through its getter as well. It also computes the code hash of ClsrStaking, by which
// the services know the real staking contract (plan L10).
//
// Usage: bun run launch:code [manifest]        after `forge build`; reads contracts/deployments/8453.json
//        bun run launch:code --staking <token> <timelock>        prints the code hash of ClsrStaking
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  createPublicClient,
  type Hex,
  isAddress,
  keccak256,
  type PublicClient,
  pad,
  parseAbi,
  size,
} from "viem";
import { checkChain } from "./chain.ts";
import { buildFolder, buildPlain } from "./forge.ts";
import { type Artifact, readArtifact } from "./hashes.ts";
import { type CompleteManifest, PINNED, readManifest } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import { paced, patient } from "./pace.ts";
import { type Addresses, CONTRACTS_DIR, type Views } from "./predict.ts";
import { complain, errorText, say } from "./terminal.ts";

type Ref = { start: number; length: number };
/** An immutable: its getter, or a name in words when it has none, and the value it must hold. */
type Immutable = { name: string; value: Hex; getter: boolean };
export type Contract = {
  name: string;
  at: Address;
  /** What its constructor takes. */
  args: readonly unknown[];
  immutables: Immutable[];
};
export type Mismatch = { contract: string; what: string; expected: string; actual: string };
type LibraryAddresses = { PriorMath: Address; MarketSettlement: Address };

const read = (name: string, value: Hex): Immutable => ({ name, value, getter: true });

/** The manifest's accounts that the main deploy writes into the contracts for good. */
export type DeployValues = {
  deployer: Address;
  owner: Address;
  guardian: Address;
  treasury: Address;
  depositor: Address;
};
export const deployValues = (m: CompleteManifest): DeployValues => ({
  deployer: m.deployer,
  owner: m.multisigs.owner.address,
  guardian: m.multisigs.guardian.address,
  treasury: m.multisigs.treasury.address,
  depositor: depositorOf(m),
});

/**
 * Every contract of the main deploy, with its immutables in the order in which the source declares them. The compiler
 * numbers them in that order, which is how they are matched. A wrong order here fails the comparison; it cannot pass it.
 */
export function deployedContracts(a: Addresses, from: DeployValues, out?: string): Contract[] {
  const { usdg, permit2, oracleRegistry, b20Factory } = PINNED;
  const viewCode = viewCodeHash(a.stockViews, out);
  /** `args` are the constructor's values; most contracts keep exactly these as their immutables. */
  const contract = (
    name: string,
    at: Address,
    immutables: Immutable[] = [],
    args: readonly unknown[] = immutables.map(({ value }) => value),
  ) => ({ name, at, args, immutables });
  const factory: Immutable[] = [
    read("calendar", a.calendar),
    read("allowList", a.allowList),
    read("pool", a.pool),
    read("oracle", a.oracle),
    read("router", a.router),
    read("staking", a.staking),
    read("marketImpl", a.marketImpl),
    read("timelock", a.timelock),
    read("guardian", from.guardian),
  ];
  return [
    contract("PriorMath", a.priorMath),
    contract("MarketSettlement", a.marketSettlement),
    contract("LMSRMarket", a.marketImpl, [
      read("USDG", usdg.address),
      read("PERMIT2", permit2.address),
    ]),
    contract(
      "Timelock",
      a.timelock,
      [
        { name: "its own address", value: a.timelock, getter: false },
        { name: "its deployer", value: from.deployer, getter: false },
        { name: "the origin of its deployment", value: from.deployer, getter: false },
      ],
      [],
    ),
    contract("ExchangeCalendar", a.calendar, [
      read("timelock", a.timelock),
      read("factory", a.factory),
    ]),
    contract(
      "StockViews",
      a.stockViews,
      [read("FACTORY", b20Factory), read("timelock", a.timelock), read("VIEW_CODEHASH", viewCode)],
      [b20Factory, oracleRegistry.address, a.timelock],
    ),
    contract("StockTokenAllowList", a.allowList, [
      read("BEACON", a.stockViews),
      read("PROXY_CODEHASH", viewCode),
      read("timelock", a.timelock),
    ]),
    contract("HousePool", a.pool, [
      read("USDG", usdg.address),
      read("router", a.router),
      read("factory", a.factory),
      read("timelock", a.timelock),
      read("depositor", from.depositor),
    ]),
    contract(
      "FeeRouter",
      a.router,
      [
        read("USDG", usdg.address),
        read("pool", a.pool),
        read("factory", a.factory),
        read("oracle", a.oracle),
        read("timelock", a.timelock),
      ],
      [usdg.address, a.pool, a.factory, a.oracle, a.timelock, from.treasury],
    ),
    contract("SettlementOracle", a.oracle, [
      read("factory", a.factory),
      read("router", a.router),
      read("timelock", a.timelock),
    ]),
    // Its constructor takes one struct with these fields.
    contract("MarketFactory", a.factory, factory, [
      Object.fromEntries(factory.map(({ name, value }) => [name, value])),
    ]),
  ];
}

/** The view of one stock, made by the hub at `stockViews`. The token and the registry lie in its storage, not in its code. */
export const viewContract = (at: Address, stockViews: Address, token: Address): Contract => ({
  name: "StockView",
  at,
  args: [token, PINNED.oracleRegistry.address],
  immutables: [read("HUB", stockViews)],
});
/** The code hash that every view of this hub has: what StockViews.VIEW_CODEHASH() must answer. */
export function viewCodeHash(stockViews: Address, out?: string): Hex {
  const none = { PriorMath: stockViews, MarketSettlement: stockViews }; // it links no library
  const contract = viewContract(stockViews, stockViews, stockViews);
  return keccak256(expectedCode(contract, readArtifact("StockView", out), none).code);
}

/** ClsrStaking as it must be at `at`, for one token and timelock. */
export const stakingContract = (at: Address, token: Address, timelock: Address): Contract => ({
  name: "ClsrStaking",
  at,
  args: [token, timelock],
  immutables: [read("token", token), read("timelock", timelock)],
});

/** A library's code starts with its own address, which the compiler leaves as zeros: PUSH20 <address> ADDRESS EQ. */
const LIBRARY_START = `73${"0".repeat(40)}3014`;

type Expected = { code: Hex; slots: (Ref & { name: string })[] };
/** The runtime code that this build gives `contract` on the chain, and where in it each immutable lies. */
export function expectedCode(
  contract: Contract,
  artifact: Pick<Artifact, "deployedBytecode">,
  libraries: LibraryAddresses,
): Expected {
  const { object, linkReferences, immutableReferences } = artifact.deployedBytecode;
  let code = object.replace(/^0x/, "");
  const put = ({ start, length }: Ref, value: Hex) => {
    if (size(value) !== length)
      throw new Error(`${contract.name}: ${size(value)} bytes for a slot of ${length}`);
    code = code.slice(0, 2 * start) + value.slice(2) + code.slice(2 * (start + length));
  };
  for (const byName of Object.values(linkReferences))
    for (const [name, refs] of Object.entries(byName)) {
      if (!(name in libraries)) throw new Error(`${contract.name} links another library, ${name}`);
      for (const ref of refs) put(ref, libraries[name as keyof LibraryAddresses]);
    }
  if (code.startsWith(LIBRARY_START)) put({ start: 1, length: 20 }, contract.at);
  const refs = Object.entries(immutableReferences ?? {})
    .sort(([x], [y]) => Number(x) - Number(y))
    .map(([, places]) => places);
  if (refs.length !== contract.immutables.length)
    throw new Error(
      `${contract.name} has ${refs.length} immutables in this build, and ${contract.immutables.length} are listed here`,
    );
  const slots = contract.immutables.flatMap(({ name, value }, i) =>
    (refs[i] ?? []).map((ref) => {
      put(ref, pad(value, { size: ref.length }));
      return { ...ref, name };
    }),
  );
  if (!/^[0-9a-f]+$/i.test(code)) throw new Error(`${contract.name} is not wholly linked`);
  return { code: `0x${code.toLowerCase()}`, slots };
}

/** Where two codes differ, with both values; null when they are equal. */
export function compareCode(contract: string, expected: Expected, actual: Hex): Mismatch | null {
  const [want, got] = [expected.code, actual.toLowerCase()];
  if (want === got) return null;
  const byte = (code: string, i: number) => code.slice(2 + 2 * i, 4 + 2 * i);
  let at = 0;
  while (byte(want, at) === byte(got, at)) at++;
  const slot = expected.slots.find((s) => at >= s.start && at < s.start + s.length);
  const [start, length] = slot ? [slot.start, slot.length] : [at, 32];
  const piece = (code: string) => `0x${code.slice(2 + 2 * start, 2 + 2 * (start + length))}`;
  const inSlot = slot ? ` (the immutable ${slot.name})` : "";
  const long =
    size(actual) === size(expected.code)
      ? ""
      : `; it has ${size(actual)} bytes, not ${size(expected.code)}`;
  return {
    contract,
    what: `code at offset ${start}${inSlot}${long}`,
    expected: piece(want),
    actual: piece(got),
  };
}

/** The libraries that the artefacts of `names` link to: they must be on the chain before them. */
export function linkedLibraries(names: readonly string[], out?: string): string[] {
  const found = names.flatMap((name) =>
    Object.values(readArtifact(name, out).deployedBytecode.linkReferences).flatMap((refs) =>
      Object.keys(refs),
    ),
  );
  return [...new Set(found)].sort();
}

/** Compares every contract with the chain. The result lists what differs; a read that fails throws. */
export async function checkCode(
  client: Pick<PublicClient, "getCode" | "readContract">,
  contracts: readonly Contract[],
  addresses: Addresses,
  out?: string,
  /** Every read is of this block, so that a node that is behind cannot show a contract without its code. */
  blockNumber?: bigint,
): Promise<Mismatch[]> {
  const libraries = {
    PriorMath: addresses.priorMath,
    MarketSettlement: addresses.marketSettlement,
  };
  const found: Mismatch[] = [];
  for (const contract of contracts) {
    const expected = expectedCode(contract, readArtifact(contract.name, out), libraries);
    const actual = (await client.getCode({ address: contract.at, blockNumber })) ?? "0x";
    const differs = compareCode(contract.name, expected, actual);
    if (differs) {
      found.push(differs);
      continue; // the getters of other code prove nothing
    }
    for (const { name, value } of contract.immutables.filter((i) => i.getter)) {
      const word = (await client.readContract({
        address: contract.at,
        abi: parseAbi([`function ${name}() view returns (bytes32)`]),
        functionName: name,
        blockNumber,
      })) as Hex;
      const want = pad(value, { size: 32 }).toLowerCase();
      if (word.toLowerCase() !== want)
        found.push({ contract: contract.name, what: `${name}()`, expected: want, actual: word });
    }
  }
  return found;
}

/** The runtime code hash of the genuine ClsrStaking for one token and timelock (plan L10), at whatever address. */
export function stakingCodeHash(token: Address, timelock: Address, out?: string): Hex {
  const contract = stakingContract(timelock, token, timelock);
  const none = { PriorMath: timelock, MarketSettlement: timelock }; // it links no library
  return keccak256(expectedCode(contract, readArtifact("ClsrStaking", out), none).code);
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "--staking") {
    const [, token = "", timelock = "", ...rest] = argv;
    if (!isAddress(token) || !isAddress(timelock) || rest.length) {
      complain("usage: bun run launch:code --staking <token> <timelock>");
      return 2;
    }
    say(stakingCodeHash(token, timelock));
    return 0;
  }
  const { manifest } = readManifest(argv[0]);
  // A rehearsal names its own record.
  const record = process.env.DEPLOYMENT_FILE ?? "deployments/8453.json";
  const {
    addresses,
    views = {},
    staking,
  } = JSON.parse(readFileSync(join(CONTRACTS_DIR, record), "utf8")) as {
    addresses: Addresses;
    views?: Views;
    staking: { token: Address } | null;
  };
  const asked = process.env[manifest.chain.rpcEnv];
  if (!asked) throw new Error(`${manifest.chain.rpcEnv} is not set`);
  const url = paced(asked);
  // The build of the deploy: a clean checkout has no other one.
  const mode = record.includes("/local/") ? "local" : "live";
  await buildPlain(mode, url, () => {});
  const out = buildFolder(mode, "plain");
  const contracts = deployedContracts(addresses, deployValues(manifest), out);
  if (staking)
    contracts.push(stakingContract(addresses.staking, staking.token, addresses.timelock));
  const client = createPublicClient({ transport: patient(url) });
  await checkChain(client);
  // A view that is not made yet is launch:views' matter: it says so, and so does the setup batch.
  for (const [ticker, at] of Object.entries(views)) {
    const token = manifest.assets[ticker]?.token;
    if (token && (await client.getCode({ address: at })))
      contracts.push(viewContract(at, addresses.stockViews, token));
  }
  const found = await checkCode(client, contracts, addresses, out);
  for (const { contract, what, expected, actual } of found)
    complain(`${contract}: ${what}\n  this build  ${expected}\n  the chain   ${actual}`);
  if (found.length === 0) say(`${contracts.length} contracts have the code of this build`);
  return found.length ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    complain(errorText(e));
    process.exitCode = 1;
  }
}
