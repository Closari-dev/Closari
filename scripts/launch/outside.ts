// What Closari's contracts build on and did not make, as it is on Base now: USDC, Permit2, the stock tokens and the factory
// behind them, Coinbase's oracle registry, Chainlink's feeds, Safe's contracts and the three multisigs.
//
//   bun run launch:outside [--manifest <path>]     reads only; ends with 0 when nothing is wrong
//
// Everything is asked of the chain through the RPC. The stock tokens and their factory are a part of Base's software: they have
// one byte of code or none, forge cannot run them, and only their answers say what they are. No answer says WHOSE a token is,
// because anybody can make one with the same name, symbol and code. That is what Coinbase's public list is for.
// launch:deploy runs all this before it sends anything, and launch:check --live runs it again.
import { chain as base, calendar } from "@closari/core";
import {
  type Address,
  createPublicClient,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  type PublicClient,
  parseAbi,
  slice,
} from "viem";
import pins from "../../contracts/config/chain.8453.json";
import { checkChain } from "./chain.ts";
import { type CompleteManifest, PINNED, readManifest } from "./input.ts";
import type { LaunchManifest } from "./manifest.ts";
import { runCommand } from "./open.ts";
import { patient } from "./pace.ts";
import { checkCreation } from "./safe.ts";
import { SAFE_VERSIONS } from "./safe-tx.ts";
import { complain, errorText, oneLine, say } from "./terminal.ts";

/** `notice`: worth a look, and no fault. */
export type Outside = { item: string; problem: string | null; notice?: string };
type Get = (url: string) => Promise<Response>;
const GET: Get = (url) => fetch(url, { signal: AbortSignal.timeout(30_000) });

const factoryAbi = parseAbi(["function isB20Initialized(address token) view returns (bool)"]);
const registryAbi = parseAbi([
  "function getOracleParams(address token) view returns (uint256 multiplier, bool paused)",
]);
const tokenAbi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function uiMultiplier() view returns (uint256)",
  "function newUIMultiplier() view returns (uint256)",
  "function effectiveAt() view returns (uint256)",
]);
const coinAbi = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function paused() view returns (bool)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
]);
const feedAbi = parseAbi([
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function phaseId() view returns (uint16)",
  "function aggregator() view returns (address)",
  "function phaseAggregators(uint16 phaseId) view returns (address)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
]);
const safeAbi = parseAbi([
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
]);

/** USDC's proxy is older than ERC-1967 and keeps its implementation here: keccak256("org.zeppelinos.proxy.implementation"). */
const COIN_IMPLEMENTATION = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
/** Safe: keccak256("guard_manager.guard.address"), "module_manager.module_guard.address" and "fallback_manager.handler.address". */
const GUARD = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
const MODULE_GUARD = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947";
const HANDLER = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
const SENTINEL = "0x0000000000000000000000000000000000000001";

type Client = PublicClient;
/** The address in a storage word. */
const addressIn = (word: Hex | undefined): Address =>
  getAddress(slice(word ?? `0x${"0".repeat(64)}`, 12, 32));
const isNone = (word: Hex | undefined): boolean => BigInt(word ?? "0x0") === 0n;
const codeHash = async (client: Client, address: Address): Promise<Hex> =>
  keccak256((await client.getCode({ address })) ?? "0x");

async function coin(client: Client): Promise<Omit<Outside, "item">> {
  const { address, codeHash: hash } = PINNED.usdg;
  if ((await codeHash(client, address)) !== hash) return { problem: "it has other code" };
  const at = { address, abi: coinAbi } as const;
  const [symbol, decimals, paused, domain, word] = await Promise.all([
    client.readContract({ ...at, functionName: "symbol" }),
    client.readContract({ ...at, functionName: "decimals" }),
    client.readContract({ ...at, functionName: "paused" }),
    client.readContract({ ...at, functionName: "DOMAIN_SEPARATOR" }),
    client.getStorageAt({ address, slot: COIN_IMPLEMENTATION }),
  ]);
  const { COIN } = base;
  if (!isAddressEqual(address, COIN.address)) return { problem: "core has another address" };
  if (symbol !== COIN.symbol || decimals !== COIN.decimals)
    return { problem: `it is ${oneLine(symbol)} with ${decimals} decimals` };
  if (domain !== COIN.domainSeparator) return { problem: "its signatures have another domain" };
  if (paused) return { problem: "Circle has paused it: nothing can be paid" };
  // Circle may change it at any time, so it is shown and not refused.
  const now = addressIn(word);
  return isAddressEqual(now, pins.usdg.implementation as Address)
    ? { problem: null }
    : {
        problem: null,
        notice: `CHANGED: the code behind it is at ${now}, and ${pins.usdg.implementation} was recorded`,
      };
}

/** Is it a finished B20 token, does it answer, and does Coinbase's registry answer for it? */
async function stock(
  client: Client,
  ticker: string,
  token: Address,
): Promise<Omit<Outside, "item">> {
  const known = base.LAUNCH_STOCKS.find((s) => s.ticker === ticker);
  if (!known || !isAddressEqual(known.token, token))
    return { problem: `core's list has ${known?.token ?? "no token"} for it` };
  if ((await codeHash(client, token)) !== PINNED.stockToken.codeHash)
    return { problem: "its code is not the single byte of a stock token" };
  const isFinished = await client.readContract({
    ...{ address: PINNED.b20Factory, abi: factoryAbi, functionName: "isB20Initialized" },
    args: [token],
  });
  if (!isFinished) return { problem: "Base's factory does not know it as a finished B20 token" };
  const at = { address: token, abi: tokenAbi } as const;
  const [symbol, decimals, now, next, effectiveAt, [multiplier, paused]] = await Promise.all([
    client.readContract({ ...at, functionName: "symbol" }),
    client.readContract({ ...at, functionName: "decimals" }),
    client.readContract({ ...at, functionName: "uiMultiplier" }),
    client.readContract({ ...at, functionName: "newUIMultiplier" }),
    client.readContract({ ...at, functionName: "effectiveAt" }),
    client.readContract({
      ...{ address: PINNED.oracleRegistry.address, abi: registryAbi },
      ...{ functionName: "getOracleParams", args: [token] },
    }),
  ]);
  if (symbol !== known.symbol) return { problem: `its symbol is ${oneLine(symbol)}` };
  if (decimals !== 8) return { problem: `it has ${decimals} decimals` };
  if (now === 0n || multiplier !== now)
    return { problem: `its multiplier is ${now}, and Coinbase's registry says ${multiplier}` };
  if (paused) return { problem: "Coinbase has paused its price: no day can be listed" };
  return next === now
    ? { problem: null }
    : {
        problem: null,
        notice: `A STEP IS SCHEDULED: its multiplier goes from ${now} to ${next} at ${new Date(Number(effectiveAt) * 1_000).toISOString()}`,
      };
}

/**
 * A feed is silent from Friday evening to Sunday evening, and longer over a holiday. One with a calm price can have written its
 * last round a day before that: AMZN's was 91 hours old when the feeds woke up after Christmas 2026. The limit stays under
 * that. A deploy that waits some hours loses nothing, and a dead feed can never be exchanged.
 */
const FEED_SILENCE = 90n * 3_600n;
/** What to do about an old price: wait for the next time the feeds write, or nothing if they should be writing now. */
export function silentFeed(age: bigint, now: bigint): string {
  const today = Math.floor(Number(now) / 86_400);
  const session = calendar
    .sessionsBetween(calendar.isoOf(today - 1), calendar.isoOf(today + 10))
    .find((s) => s.openTs > now);
  const wakes = session ? calendar.feedsReopenAt(Number(now), session.dayId) : null;
  const old = `its newest price is ${age / 3_600n} hours old`;
  return wakes === null
    ? `${old}, and the feeds are writing now: this one may be dead`
    : `${old}. The feeds rest until ${new Date(wakes * 1_000).toISOString().slice(0, 16)} UTC: try again an hour after that. If it is still silent then, it may be dead`;
}
async function feed(
  client: Client,
  ticker: string,
  address: Address,
): Promise<Omit<Outside, "item">> {
  const at = { address, abi: feedAbi } as const;
  const [description, decimals, phase, aggregator, [, answer, , updatedAt], { timestamp }] =
    await Promise.all([
      client.readContract({ ...at, functionName: "description" }),
      client.readContract({ ...at, functionName: "decimals" }),
      client.readContract({ ...at, functionName: "phaseId" }),
      client.readContract({ ...at, functionName: "aggregator" }),
      client.readContract({ ...at, functionName: "latestRoundData" }),
      client.getBlock(),
    ]);
  // Only the proxy answers our contracts; an aggregator refuses them.
  const current = await client.readContract({
    ...{ ...at, functionName: "phaseAggregators" },
    args: [phase],
  });
  if (phase === 0 || !isAddressEqual(current, aggregator))
    return { problem: "it is not Chainlink's proxy but something behind or beside it" };
  if (!new RegExp(`^Coinbase ${ticker}( / USD)?$`).test(description))
    return { problem: `it calls itself "${oneLine(description)}"` };
  if (decimals !== 8) return { problem: `it has ${decimals} decimals` };
  if (answer <= 0n) return { problem: "it has no price" };
  const age = timestamp - updatedAt;
  return age > FEED_SILENCE ? { problem: silentFeed(age, timestamp) } : { problem: null };
}

const sorted = (all: readonly string[]) =>
  all
    .map((a) => a.toLowerCase())
    .sort()
    .join();
/** The multisig as the manifest says, made of Safe's own contracts, and nobody but its owners can move anything. */
export async function safeProblem(
  client: Client,
  {
    address,
    owners,
    threshold,
  }: { address: Address; owners: readonly string[]; threshold: number },
  isUnused: boolean,
): Promise<string | null> {
  const hash = await codeHash(client, address);
  const { proxyCodeHashes, implementations, fallbackHandlers } = PINNED.safe;
  if (!proxyCodeHashes.includes(hash))
    return (await client.getCode({ address }))
      ? "its code is no Safe's"
      : "there is no contract at this address on Base: a Safe on another chain is not here by itself";
  const word = (slot: Hex) => client.getStorageAt({ address, slot });
  const at = { address, abi: safeAbi } as const;
  const [singleton, guard, moduleGuard, handler, version, nonce, own, asks, [modules]] =
    await Promise.all([
      word("0x0"),
      word(GUARD),
      word(MODULE_GUARD),
      word(HANDLER),
      client.readContract({ ...at, functionName: "VERSION" }),
      client.readContract({ ...at, functionName: "nonce" }),
      client.readContract({ ...at, functionName: "getOwners" }),
      client.readContract({ ...at, functionName: "getThreshold" }),
      client.readContract({
        ...{ ...at, functionName: "getModulesPaginated", args: [SENTINEL, 10n] },
      }),
    ]);
  const pinned = async (list: { addresses: string[]; codeHashes: string[] }, one: Address) => {
    const i = list.addresses.findIndex((a) => isAddressEqual(a as Address, one));
    return i >= 0 && (await codeHash(client, one)) === list.codeHashes[i];
  };
  if (!(await pinned(implementations, addressIn(singleton))))
    return `it runs the code at ${addressIn(singleton)}, which is not Safe's`;
  if (!(await pinned(fallbackHandlers, addressIn(handler))))
    return `its fallback handler ${addressIn(handler)} is not Safe's`;
  if (!SAFE_VERSIONS.some((v) => v === version)) return "it has a version that is not known here";
  if (sorted(own) !== sorted(owners)) return `its owners are ${own.join(", ")}`;
  if (asks !== BigInt(threshold)) return `it asks for ${asks} signatures, not ${threshold}`;
  if (modules.length)
    return `it has the module ${modules.join(", ")}, which can act without its owners`;
  if (!isNone(guard)) return `it has the guard ${addressIn(guard)}`;
  if (!isNone(moduleGuard)) return `it has the module guard ${addressIn(moduleGuard)}`;
  if (isUnused && nonce !== 0n)
    return `it has sent ${nonce} transactions already, and the deploy takes only an unused one`;
  return checkCreation(client, address);
}

const LIST = "https://api.coinbase.com/v1/tokenized-stocks";
/** More pages than the list has by far: it had 6 on 2026-12-25. */
const MOST_PAGES = 60;
type Listed = { contract_address: string; symbol: string };
/** Every token of Coinbase's public list, page by page. */
export async function coinbaseList(get: Get = GET): Promise<Listed[]> {
  const all: Listed[] = [];
  let page: string | undefined;
  for (let i = 0; i < MOST_PAGES; i++) {
    const response = await get(page ? `${LIST}?page_token=${encodeURIComponent(page)}` : LIST);
    if (!response.ok) throw new Error(`Coinbase's list answers ${response.status}`);
    const { tokens, next_page_token } = (await response.json()) as {
      tokens?: Listed[];
      next_page_token?: string | null;
    };
    if (!Array.isArray(tokens)) throw new Error("Coinbase's list has another form than it had");
    all.push(...tokens);
    if (!next_page_token) return all;
    page = next_page_token;
  }
  throw new Error(`Coinbase's list has more than ${MOST_PAGES} pages`);
}
/** What speaks against the addresses, going by that list; null when each token stands there once, under its own symbol. */
export function listProblem(
  tokens: Readonly<Record<string, string>>,
  list: readonly Listed[],
): string | null {
  const wrong = Object.entries(tokens).flatMap(([ticker, token]) => {
    // One that joins later is not in core's list yet: Coinbase calls all of them so.
    const symbol = base.LAUNCH_STOCKS.find((s) => s.ticker === ticker)?.symbol ?? `${ticker}c`;
    const named = list.filter((t) => t.symbol === symbol);
    const [own] = named;
    if (!own) return [`${ticker}: the list has no ${symbol}`];
    if (named.length > 1) return [`${ticker}: the list has ${symbol} ${named.length} times`];
    return own.contract_address.toLowerCase() === token.toLowerCase()
      ? []
      : [`${ticker}: the list has ${symbol} at ${oneLine(own.contract_address)}, not at ${token}`];
  });
  return wrong.length ? wrong.join("; ") : null;
}

/** The manifest's tokens against the list as it is now. Every check asks it: an address says nothing about its owner. */
export const coinbaseProblem = async (
  { assets }: Pick<LaunchManifest, "assets">,
  get: Get = GET,
): Promise<string | null> => tokensProblem(tokensOf(assets), get);
export const tokensProblem = async (
  tokens: Readonly<Record<string, string>>,
  get: Get = GET,
): Promise<string | null> => listProblem(tokens, await coinbaseList(get));
const tokensOf = (assets: LaunchManifest["assets"]) =>
  Object.fromEntries(Object.entries(assets).map(([ticker, { token }]) => [ticker, token]));

/** An address of ours, under the prefix of the B20 tokens, where nobody has made one. */
const NOT_MADE = "0xb200000000000000000000000000000000000001";
/** Everything, each item on its own: one that cannot be read is a fault, and the others are looked at all the same. */
export async function outsideFindings(
  client: Client,
  m: CompleteManifest,
  { isUnused = true, get = GET }: { isUnused?: boolean; get?: Get } = {},
): Promise<Outside[]> {
  const measure = async (
    item: string,
    check: () => Promise<Omit<Outside, "item">>,
  ): Promise<Outside> => {
    try {
      return { item, ...(await check()) };
    } catch (e) {
      return { item, problem: `could not be checked: ${errorText(e)}` };
    }
  };
  const plain = (problem: Promise<string | null>) => async () => ({ problem: await problem });
  const hashOf = async (address: Address, hash: Hex) =>
    (await codeHash(client, address)) === hash ? null : "it has other code";
  const assets = Object.entries(m.assets);
  const found = [
    await measure("USDC", () => coin(client)),
    await measure("Permit2", () =>
      plain(hashOf(PINNED.permit2.address, PINNED.permit2.codeHash))(),
    ),
    await measure("Coinbase's registry", () =>
      plain(hashOf(PINNED.oracleRegistry.address, PINNED.oracleRegistry.codeHash))(),
    ),
    // One that said yes to everything would prove nothing for the stocks.
    await measure("Base's token factory", async () => {
      const asked = [PINNED.usdg.address, PINNED.oracleRegistry.address, NOT_MADE] as const;
      const said = await Promise.all(
        asked.map((token) =>
          client.readContract({
            ...{ address: PINNED.b20Factory, abi: factoryAbi, functionName: "isB20Initialized" },
            args: [token],
          }),
        ),
      );
      const i = said.indexOf(true);
      return {
        problem: i < 0 ? null : `it calls ${asked[i]} a finished B20 token, which it is not`,
      };
    }),
  ];
  for (const [ticker, { token, clFeed }] of assets) {
    found.push(await measure(`${ticker}'s token`, () => stock(client, ticker, token)));
    found.push(await measure(`${ticker}'s feed`, () => feed(client, ticker, clFeed)));
  }
  found.push(
    await measure("Coinbase's list", async () => ({
      problem: await coinbaseProblem(m, get),
    })),
  );
  for (const [role, multisig] of Object.entries(m.multisigs))
    found.push(
      await measure(`${role} multisig`, async () => ({
        problem: await safeProblem(client, multisig, isUnused),
      })),
    );
  return found;
}
export const outsideLines = (found: readonly Outside[]): string[] =>
  found.map(({ item, problem, notice }) =>
    problem
      ? `WRONG  ${item}: ${problem}`
      : notice
        ? `NOTICE ${item}: ${notice}`
        : `ok     ${item}`,
  );
/** Null when nothing is wrong. */
export function outsideProblem(found: readonly Outside[]): string | null {
  const wrong = found.filter(({ problem }) => problem !== null);
  return wrong.length ? wrong.map(({ item, problem }) => `${item}: ${problem}`).join("; ") : null;
}

if (import.meta.main) {
  const [option, path, ...rest] = process.argv.slice(2);
  if ((option && (option !== "--manifest" || !path)) || rest.length) {
    complain("usage: bun run launch:outside [--manifest <path>]");
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const { manifest } = readManifest(path);
      const url = process.env[manifest.chain.rpcEnv];
      if (!url) throw new Error(`${manifest.chain.rpcEnv} is not set`);
      const client = createPublicClient({ transport: patient(url) }) as PublicClient;
      await checkChain(client);
      const isUsed = await client.getTransactionCount({ address: manifest.deployer });
      const found = await outsideFindings(client, manifest, { isUnused: isUsed === 0 });
      for (const line of outsideLines(found)) say(line);
      const wrong = found.filter(({ problem }) => problem !== null).length;
      say(
        wrong
          ? `${wrong} WRONG: the launch does not go on`
          : "everything outside is as it was reviewed",
      );
      return wrong === 0;
    });
}
