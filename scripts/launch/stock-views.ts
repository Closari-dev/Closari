// The views of the stocks: contracts/src/base/StockViews.sol makes one small contract for each stock token, which answers what
// Closari's contracts ask of a stock. To them, to their events and to every batch, the view is "the token"; the manifest and
// Coinbase's list have the token itself.
//
//   bun run launch:views [--manifest <path>]                        what is there and what is missing; sends nothing
//   bun run launch:views [--manifest <path>] --broadcast <signer>   makes the missing ones, one transaction for each
//
// It comes after the deploy and before the setup batch, and only what is missing is sent: after a stop, run the same command
// again. The deployer sends it, with the signers of launch:deploy; for a stock that joins later any account can, with --from.
// No forge script does it: Base's stock tokens are a part of
// the chain's software, which forge cannot run, and only the chain itself can say whether a token answers.
import { setTimeout as sleep } from "node:timers/promises";
import { marketFactoryAbi, stockTokenAllowListAbi, timelock } from "@closari/core";
import {
  type Address,
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  getAddress,
  getCreate2Address,
  type Hex,
  isAddress,
  isAddressEqual,
  keccak256,
  type PublicClient,
  parseAbi,
  zeroAddress,
  zeroHash,
} from "viem";
import { CHAIN_ID, checkChain, dataFee, TRANSACTION_GAS } from "./chain.ts";
import {
  confirm,
  type Deployment,
  type Io,
  type Options,
  parseArgs,
  signerProblem,
} from "./deploy.ts";
import { buildFolder, buildPlain, castSend } from "./forge.ts";
import { codeHashes, committedHashes, hashProblems, readArtifact } from "./hashes.ts";
import { type CompleteManifest, PINNED } from "./input.ts";
import { type Open, openDeployment, runCommand } from "./open.ts";
import { tokensProblem } from "./outside.ts";
import { type Addresses, type Prediction, type Views, writeJson } from "./predict.ts";
import { checkWaiting } from "./progress.ts";
import { ask, complain, say } from "./terminal.ts";
import type { Transaction } from "./words.ts";

/** The address that the hub at `stockViews` gives the view of a token: CREATE2, salt 0. `out` is the folder of a build. */
export function viewAddress(stockViews: Address, token: Address, out?: string): Address {
  const code = `0x${readArtifact("StockView", out).bytecode.object.replace(/^0x/, "")}` as Hex;
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }],
    [token, PINNED.oracleRegistry.address],
  );
  return getCreate2Address({ from: stockViews, salt: zeroHash, bytecode: concat([code, args]) });
}
export const viewAddresses = (
  stockViews: Address,
  { assets }: Pick<CompleteManifest, "assets">,
  out?: string,
): Views =>
  Object.fromEntries(
    Object.entries(assets).map(([ticker, { token }]) => [
      ticker,
      viewAddress(stockViews, token, out),
    ]),
  );
/** The predictions with the views of the manifest's stocks, from a build that is the one which CI checks. */
export async function withViews(
  all: readonly Prediction[],
  m: CompleteManifest,
): Promise<Prediction[]> {
  await buildPlain("live", "http://127.0.0.1", () => {});
  const out = buildFolder("live", "plain");
  const other = hashProblems(codeHashes(out), committedHashes());
  if (other.length) throw new Error(`this build is not the committed one: ${other.join(", ")}`);
  return all.map((p) => ({ ...p, views: viewAddresses(p.addresses.stockViews, m, out) }));
}

const hubAbi = parseAbi([
  "function registry() view returns (address)",
  "function VIEW_CODEHASH() view returns (bytes32)",
  "function viewOf(address token, address registry) view returns (address)",
  "function create(address token) returns (address)",
]);
const viewAbi = parseAbi([
  "function token() view returns (address)",
  "function registry() view returns (address)",
  "function uiMultiplier() view returns (uint256)",
  "function oraclePaused() view returns (bool)",
]);

type Reader = Pick<PublicClient, "getCode" | "readContract">;
export type ViewState = {
  ticker: string;
  token: Address;
  /** The view that the hub has made for the token; null while there is none. */
  view: Address | null;
  /** What is wrong; null when nothing is. A missing view is a fault as well. */
  problem: string | null;
};
/**
 * The view of each stock as the hub on the chain has it, never as a view says of itself: a forged one can have the same code
 * hash and answer the right token. `tokens` are Coinbase's, `recorded` the views in the record of the deploy, which were predicted.
 */
export async function viewStates(
  client: Reader,
  stockViews: Address,
  tokens: Views,
  recorded: Views,
  blockNumber?: bigint,
): Promise<ViewState[]> {
  const hub = { address: stockViews, abi: hubAbi, blockNumber } as const;
  const registry = PINNED.oracleRegistry.address;
  const [codeHash, now] = await Promise.all([
    client.readContract({ ...hub, functionName: "VIEW_CODEHASH" }),
    client.readContract({ ...hub, functionName: "registry" }),
  ]);
  return Promise.all(
    Object.entries(tokens).map(async ([ticker, token]): Promise<ViewState> => {
      const view = await client.readContract({
        ...{ ...hub, functionName: "viewOf" },
        args: [token, registry],
      });
      const is = (problem: string | null) => ({ ticker, token, view, problem });
      if (isAddressEqual(view, zeroAddress))
        return { ticker, token, view: null, problem: "is not made yet: bun run launch:views" };
      if (!isAddressEqual(now, registry))
        return is(`cannot be trusted: the hub has the registry ${now}, and ${registry} is pinned`);
      const expected = recorded[ticker];
      if (!expected || !isAddressEqual(expected, view))
        return is(`is ${view}, and the record of the deploy has ${expected ?? "none"}`);
      const at = { address: view, abi: viewAbi, blockNumber } as const;
      if (keccak256((await client.getCode({ address: view, blockNumber })) ?? "0x") !== codeHash)
        return is(`${view} has other code than the hub's views`);
      const [of, its] = await Promise.all([
        client.readContract({ ...at, functionName: "token" }),
        client.readContract({ ...at, functionName: "registry" }),
      ]);
      if (!isAddressEqual(of, token)) return is(`${view} is of the token ${of}, not ${token}`);
      if (!isAddressEqual(its, registry)) return is(`${view} reads the registry ${its}`);
      try {
        await client.readContract({ ...at, functionName: "uiMultiplier" });
        await client.readContract({ ...at, functionName: "oraclePaused" });
      } catch {
        return is(`${view} does not answer: the token or Coinbase's registry refuses a read`);
      }
      return is(null);
    }),
  );
}
/** What is wrong with the views of the manifest's stocks, one line for each. */
export async function viewFaults({
  client,
  deployment,
  tokens,
  block,
}: Pick<Open, "client" | "deployment" | "tokens" | "block">): Promise<string[]> {
  const { addresses, views } = deployment;
  const states = await viewStates(client, addresses.stockViews, tokens, views, block);
  return states.flatMap(({ ticker, problem }) =>
    problem ? [`the view of ${ticker} ${problem}`] : [],
  );
}

/** The stocks that these calls are about, as our contracts have them: `setAsset` in a proposal and `setSkip`. */
export function stocksIn(calls: readonly Transaction[], a: Addresses): Address[] {
  const read = (to: Address, data: Hex): Address[] => {
    try {
      if (isAddressEqual(to, a.timelock)) {
        const { functionName, args } = decodeFunctionData({ abi: timelock.timelockAbi, data });
        if (functionName !== "propose" && functionName !== "execute") return [];
        return (timelock.callsOf(args[1]) ?? []).flatMap((c) => read(c.to, c.data));
      }
      if (isAddressEqual(to, a.allowList)) {
        const { functionName, args } = decodeFunctionData({ abi: stockTokenAllowListAbi, data });
        return functionName === "setAsset" ? [getAddress(args[0])] : [];
      }
      if (isAddressEqual(to, a.factory)) {
        const { functionName, args } = decodeFunctionData({ abi: marketFactoryAbi, data });
        return functionName === "setSkip" ? args[0].map((token) => getAddress(token)) : [];
      }
    } catch {}
    return [];
  };
  return [...new Set(calls.flatMap(({ to, data }) => read(to, data)))];
}
/**
 * One line for each stock of a file, for its signers. A view's own word counts for nothing: a forged one can have the same code
 * and name the right token. Only our hub knows which views it made, so it is asked (`viewOf`), and its answer has to be the
 * address that the record of the deploy has, which was predicted from the hub, the token and the code.
 */
export async function madeByHub(
  client: Reader | null,
  { addresses, views, formerViews = {} }: Pick<Deployment, "addresses" | "views" | "formerViews">,
  tokens: Views,
  calls: readonly Transaction[],
): Promise<{ lines: string[]; faults: string[]; isChecked: boolean }> {
  const found = stocksIn(calls, addresses);
  if (found.length === 0) return { lines: [], faults: [], isChecked: true };
  const states = client ? await viewStates(client, addresses.stockViews, tokens, views) : null;
  const isOld = await Promise.all(
    found.map(async (at) => {
      const own = Object.entries(formerViews).find(([, old]) =>
        old.some((view) => isAddressEqual(view, at)),
      );
      const token = own && tokens[own[0]];
      if (!own || !token) return null;
      const made = client ? await isFormer(client, addresses.stockViews, at, token) : null;
      const head = `${own[0]}, its FORMER view ${at}`;
      return { at, head, fault: made === null ? "NOT CHECKED" : made ? null : "NO" };
    }),
  );
  const all = found.map((at, i) => {
    const old = isOld[i];
    if (old) return old;
    const ticker = Object.keys(views).find((t) => isAddressEqual(views[t] as Address, at));
    const token = ticker ? tokens[ticker] : undefined;
    if (!ticker || !token) return { at, head: `UNKNOWN STOCK, view ${at}`, fault: "no" };
    const state = states?.find((s) => s.ticker === ticker);
    const head = `${ticker}, Coinbase's token ${getAddress(token)}, view ${at}`;
    if (!states) return { at, head, fault: "NOT CHECKED" };
    const isOurs = state?.view && isAddressEqual(state.view, at) && state.problem === null;
    return {
      at,
      head,
      fault: isOurs ? null : `NO: the view ${state?.problem ?? "is another one"}`,
    };
  });
  return {
    lines: all.map(
      ({ head, fault }) => `stock           ${head}, made by our hub: ${fault ?? "yes"}`,
    ),
    faults: all.flatMap(({ head, fault }) => (fault && fault !== "NOT CHECKED" ? [head] : [])),
    isChecked: states !== null,
  };
}

/** What a person reads before the phrase and afterwards. Nothing on the chain says whose a token is. */
export const viewLines = (states: readonly ViewState[]): string[] => [
  ...states.map(
    ({ ticker, token, view, problem }) =>
      `${ticker.padEnd(15)} ${view ?? "no view"} answers for the token ${getAddress(token)}${problem ? `: the view ${problem}` : ""}`,
  ),
  "Compare each token with Coinbase's own list, by eye: anybody can make one with the same name. bun run launch:outside compares them too",
];

export const viewsPhrase = (tickers: readonly string[], sender: Address, isLocal: boolean) =>
  `${isLocal ? "rehearse: " : ""}make the views of ${tickers.join(", ")} on ${CHAIN_ID} from ${sender}`;

/** Whether our hub made this view for the token with a registry that is not the pinned one any more. */
async function isFormer(
  client: Reader,
  stockViews: Address,
  view: Address,
  token: Address,
): Promise<boolean> {
  if (((await client.getCode({ address: view })) ?? "0x") === "0x") return false;
  const registry = await client.readContract({
    ...{ address: view, abi: viewAbi, functionName: "registry" },
  });
  if (isAddressEqual(registry, PINNED.oracleRegistry.address)) return false;
  const made = await client.readContract({
    ...{ address: stockViews, abi: hubAbi, functionName: "viewOf", args: [token, registry] },
  });
  return isAddressEqual(made, view);
}

const withMargin = (gas: bigint) => (gas * 5n) / 4n + 50_000n;
const PATIENCE = { tries: 20, waitMs: 1_500 };
/** Makes the views that are missing. Returns whether all are there and right. */
export async function makeViews(
  {
    manifest: path,
    broadcast,
    signer,
    from,
  }: Pick<Options, "manifest" | "broadcast" | "signer"> & { from?: Address | undefined },
  { print, ask: question }: Io,
  { tries, waitMs } = PATIENCE,
): Promise<boolean> {
  const { client, manifest, deployment, tokens, mode, url, recordPath } = await openDeployment(
    path,
    print,
  );
  const { stockViews } = deployment.addresses;
  const views: Record<string, Address> = { ...deployment.views };
  const former = structuredClone(deployment.formerViews ?? {}) as Record<string, Address[]>;
  const read = () => viewStates(client, stockViews, tokens, views);
  const states = await read();
  const missing = states.filter(({ view }) => view === null);
  for (const line of viewLines(states)) print(line);
  if (states.some(({ view, problem }) => view !== null && problem !== null)) {
    print("SOMETHING IS WRONG with a view that is there: do not go on with the setup");
    return false;
  }
  if (missing.length === 0) {
    print("every stock has its view");
    return true;
  }
  if (!broadcast) {
    print(`${missing.length} missing. Nothing was sent; --broadcast <signer> makes them`);
    return false;
  }
  const refused = signerProblem(mode, signer);
  if (refused) throw new Error(refused);
  await checkWaiting(client);
  // On the live chain a token that is not on Coinbase's list gets no view, and neither does one that could not be compared.
  const list = mode === "live" ? await tokensProblem(tokens) : null;
  if (list) throw new Error(`Coinbase's list: ${list}`);

  const sender = from ?? manifest.deployer;
  const [mined, pending] = await Promise.all([
    client.getTransactionCount({ address: sender, blockTag: "latest" }),
    client.getTransactionCount({ address: sender, blockTag: "pending" }),
  ]);
  if (pending > mined)
    throw new Error(
      "a transaction of this account is still waiting: run the same command again when it is through",
    );
  // With the registry of before, the hub would answer with the view that is there, and nothing would be new.
  const now = await client.readContract({
    ...{ address: stockViews, abi: hubAbi, functionName: "registry" },
  });
  if (!isAddressEqual(now, PINNED.oracleRegistry.address))
    throw new Error(
      `the hub still has the registry ${now}, and ${PINNED.oracleRegistry.address} is pinned: bun run launch:batch --registry, by the owner, comes first`,
    );
  // Each one is tried on the chain itself before anything is sent.
  const hub = { address: stockViews, abi: hubAbi, functionName: "create" } as const;
  const calls: { ticker: string; token: Address; gas: bigint }[] = [];
  for (const { ticker, token } of missing) {
    const call = { ...hub, args: [token], account: sender } as const;
    const { result } = await client.simulateContract(call).catch(() => {
      throw new Error(
        `the chain refuses a view for ${ticker} (${token}): it is no finished B20 token, or the token or Coinbase's registry does not answer`,
      );
    });
    const expected = views[ticker];
    // After a change of the registry a stock gets another view. The one before stays in the record: its days go on with it.
    if (expected && (await isFormer(client, stockViews, expected, token)))
      former[ticker] = [...(former[ticker] ?? []), expected];
    else if (expected && !isAddressEqual(expected, result))
      throw new Error(`the view of ${ticker} would be ${result}, and ${expected} was predicted`);
    views[ticker] = result;
    const gas = withMargin(await client.estimateContractGas(call));
    if (gas > TRANSACTION_GAS)
      throw new Error(`the view of ${ticker} needs ${gas} gas, more than one transaction may use`);
    calls.push({ ticker, token, gas });
  }
  const data = calls.map(({ token }) =>
    encodeFunctionData({ abi: hubAbi, functionName: "create", args: [token] }),
  );
  const [price, balance, posting] = await Promise.all([
    client.getGasPrice(),
    client.getBalance({ address: sender }),
    dataFee(client, data),
  ]);
  const needed = 2n * (calls.reduce((sum, { gas }) => sum + gas, 0n) * price + posting);
  if (balance < needed)
    throw new Error(
      `${sender} has ${formatEther(balance)} ETH, and the views can need ${formatEther(needed)}`,
    );
  const tickers = calls.map(({ ticker }) => ticker);
  confirm(viewsPhrase(tickers, sender, mode === "local"), question);
  for (const { ticker, token, gas } of calls) {
    await checkChain(client);
    const call = { to: stockViews, signature: "create(address)", args: [token], from: sender, gas };
    // What cast says does not count: an answer can be lost on the way. The chain says what is there.
    await castSend(call, signer, url, print);
    let made = false;
    for (let i = 0; i < tries && !made; i++) {
      if (i) await sleep(waitMs);
      const now = await read().catch(() => []);
      made = now.some((s) => s.ticker === ticker && s.view !== null);
    }
    if (!made)
      throw new Error(
        `the view of ${ticker} is not there. Nothing is lost: wait a minute and run the same command again, it makes only what is missing`,
      );
  }
  const after = await read();
  for (const line of viewLines(after)) print(line);
  if (after.some(({ problem }) => problem !== null)) return false;
  // A stock that was added after the deploy, or whose view was replaced, gets its place in the record.
  if (Object.entries(views).some(([ticker, view]) => deployment.views[ticker] !== view)) {
    const formerViews = Object.keys(former).length ? { formerViews: former } : {};
    writeJson(recordPath, { ...deployment, views, ...formerViews });
    print("the record of the deploy has the new view: commit it");
  }
  print("every stock has its view");
  return true;
}

const USAGE = `usage: bun run launch:views [--manifest <path>]                       what is there; sends nothing
       bun run launch:views [--manifest <path>] --broadcast <signer>  makes the views that are missing
       signer: --ledger, --trezor or --account <forge keystore>, and --hd-path <path> for a hardware wallet;
         --unlocked only on a local anvil node
       --from <address>: another account than the deployer, for a stock that joins after the launch`;

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--from");
  const [, from = ""] = at < 0 ? [] : argv.splice(at, 2);
  const options = at >= 0 && !isAddress(from) ? "--from takes an address" : parseArgs(argv);
  const wrong =
    typeof options === "string"
      ? options
      : options.staking || options.goesOn
        ? "launch:views has no --staking and no --continue: it always makes only what is missing"
        : null;
  if (wrong !== null || typeof options === "string") {
    complain(`${wrong}\n${USAGE}`);
    process.exitCode = 2;
  } else {
    const sender = at < 0 ? {} : { from: getAddress(from) };
    await runCommand(() => makeViews({ ...options, ...sender }, { print: say, ask }));
  }
}
