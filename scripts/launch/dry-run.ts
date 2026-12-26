// The launch, rehearsed on a copy of the live chain (M8 spec §8.5): infra/runbook-launch.md from the practice Safes to the
// evening of the launch day, with the real USDC, price feeds, Safe contracts and Coinbase's registry, and with the same
// commands that people type on the day.
//
// NOT REAL in it: the stock tokens and the factory behind them. They are a part of Base's software, and a node of this
// computer cannot run them. Mocks stand in their places (contracts/test/mocks/MockB20.sol), with the values that the real
// tokens gave just before. That the real ones answer is asked on the real chain first, and nothing else proves it.
//
//   RPC_8453=<url> bun run launch:dry-run [--manifest <path>] [--stop-after <1..11>] [--archive-limit <calls>]
//     [--day <launch day>] [--port <port>] [--final-delay <with-opening|later>] [--stocks <NVDA,TSLA>] [--limit <requests>]
//
// It prints one line for each step. Everything that a person would see goes to contracts/launch-rehearsal/rehearsal.log.
// Without a manifest it takes the example's values and made-up accounts, with the dates moved to the next launch day that can
// still be prepared, and the chain's own Safe factories make the multisigs. With one it uses that manifest's accounts and Safes.
// Every transaction goes to an anvil node of this computer that started from the chain's newest block and only reads from it.
// RPC_8453_SECOND, if set, is asked when the first RPC gives no answer.
// RPC_8453_ARCHIVE, if set, is asked only for state that the first RPC has dropped; those calls are counted and limited.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  calendar,
  feeRouterAbi,
  housePoolAbi,
  iUSDGAbi,
  lMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type Address,
  concat,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  formatGwei,
  formatUnits,
  type Hex,
  hashStruct,
  isAddressEqual,
  keccak256,
  maxUint256,
  type PublicClient,
  parseAbi,
  toHex,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, sign as signHash } from "viem/accounts";
import { intentHash, RECEIVE_WITH_AUTHORIZATION } from "../../apps/api/src/trade/intent.ts";
import pinnedAssets from "../../contracts/config/assets.8453.json";
import {
  cutAfter,
  type Local,
  limited,
  type Multisig,
  type StockValues,
  startLocalBase,
} from "../test/e2e/chain.ts";
import { type BuilderFile, budgetOf, callOf } from "./batch.ts";
import { dataFee, RPC, SECOND_RPC, TRANSACTION_GAS } from "./chain.ts";
import { readDeployment } from "./deploy.ts";
import { FILES, LOCAL_DEPLOYED_PATH, notedPath } from "./files.ts";
import { type CompleteManifest, PINNED, readManifest } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import { byViews, runCommand } from "./open.ts";
import { type Outside, outsideFindings, outsideLines, outsideProblem } from "./outside.ts";
import { paced, patient } from "./pace.ts";
import { largest, poolNeeded } from "./pool.ts";
import { tradedMarkets } from "./pool-level.ts";
import { CONTRACTS_DIR, predict, predictedPath, STEPS } from "./predict.ts";
import { findTransaction } from "./progress.ts";
import { startRelay } from "./relay.ts";
import { complain, say } from "./terminal.ts";
import { completeJson, movedTo, stockEntry, synthetic } from "./testing.ts";
import { usdc } from "./words.ts";

const ROOT = join(CONTRACTS_DIR, "..");
const LOG = join(CONTRACTS_DIR, FILES.local, "rehearsal.log");
const PORT = 18_617;
const HOUR = 3_600;
/** 10:00 ET on the day before the launch day. */
const DEPLOYED_BEFORE_OPEN = 23 * HOUR + 30 * 60;
/** The feeds write again at 20:00 ET on Sunday. The day is listed ten minutes later. */
const LISTED_BEFORE_OPEN = 13 * HOUR + 20 * 60;
const BELL_TO_LISTING = 10 * 60;
/** Chainlink's aggregator can hold a new round back for some minutes, so the copy's clock is ahead of the round. */
const WRITTEN_BEFORE_LISTING = 9 * 60;
/** Tells the commands that the record, and the prediction beside it, are a rehearsal's. */
const REHEARSED = { DEPLOYMENT_FILE: "deployments/local/8453.json" };
/** One practice Safe in every version that the deploy accepts. */
const PRACTICE = { owner: "1.5.0", guardian: "1.4.1", treasury: "1.3.0" } as const;
/** ISettlementOracle.VoidReason. */
const TIE_ZONE = 3;
/** The spare deployer's account in the prediction. */
const SPARE = synthetic(0x13) as Address;

/** The earliest full trading day whose eve is still ahead at `now`: the launch day itself, until that has passed. */
export function nextLaunchDay(now: number): calendar.Session {
  const from = calendar.isoOf(Math.floor(now / 86_400));
  const day = calendar
    .sessionsBetween(from, calendar.COVERED_TO)
    .find((s) => !s.early && s.openTs - DEPLOYED_BEFORE_OPEN > now);
  if (!day) throw new Error("core's calendar table has no full trading day left");
  return day;
}

/** A launch day that somebody has named, while its eve is still ahead at `now`. */
export function launchDayOf(iso: string, now: number): calendar.Session {
  const day = calendar.sessionFor(iso);
  if (!day) throw new Error(`${iso} is no trading day`);
  if (day.openTs - DEPLOYED_BEFORE_OPEN <= now)
    throw new Error(`the eve of the launch day ${iso} is over`);
  return day;
}
/**
 * When the launch day is listed: after a weekend or a holiday once the feeds write again, at 20:00 ET. If the eve is a trading
 * day itself, right after its bell: the factory refuses the day before that.
 */
export function listingOf({ iso, openTs }: calendar.Session): { at: number; afterBell: boolean } {
  const eve = calendar.sessionFor(calendar.isoOf(calendar.dayIdOf(iso) - 1));
  return eve
    ? { at: eve.closeTs + BELL_TO_LISTING, afterBell: true }
    : { at: openTs - LISTED_BEFORE_OPEN, afterBell: false };
}

// ------------------------------------------------------------------------------------------------------- the price feeds

const feedAbi = parseAbi([
  "function aggregator() view returns (address)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80)",
]);
/** A round as Chainlink's DualAggregator 1.0.0 packs it: int192 answer, uint32 observed, uint32 recorded. */
export const packedRound = (answer: bigint, observed: bigint, recorded: bigint): Hex =>
  toHex((recorded << 224n) | (observed << 192n) | BigInt.asUintN(192, answer), { size: 32 });
export const roundSlot = (round: bigint, slot: bigint): Hex =>
  keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [round, slot]));

export type WriteRound = (node: Local, feed: Address, at: bigint, moveBps: number) => Promise<void>;
/** A price that has moved by `bps`. */
export const moved = (price: bigint, bps: number): bigint =>
  (price * BigInt(10_000 + bps)) / 10_000n;
/**
 * How far the price moves on the launch day, in bps: a copy of the chain gets no new prices, and a market whose strike is the
 * price at the listing would always void as a tie. It ends three tie bands away from every strike and edge of the template, a
 * distance that the rounding of strikes does not use up.
 */
export function dayMove(
  { strikeBps, edgeBps }: CompleteManifest["template"],
  bandBps: number,
): number {
  const lines = [...strikeBps, ...edgeBps];
  const isFar = (bps: number) => lines.every((line) => Math.abs(bps - line) >= 3 * bandBps);
  let bps = 0;
  while (!isFar(bps)) bps += bandBps;
  return bps;
}
/**
 * Gives a feed's newest round a new time, as if the feed had written its price at `at`, moved by `moveBps`: a copy of the
 * chain gets no rounds of its own. The place of the round is looked for, never assumed: a slot counts only if it holds
 * exactly what the feed answers.
 */
export async function writeRound(
  node: Pick<Local, "client" | "test">,
  feed: Address,
  at: bigint,
  moveBps = 0,
): Promise<void> {
  const read = { address: feed, abi: feedAbi } as const;
  const aggregator = await node.client.readContract({ ...read, functionName: "aggregator" });
  const latest = () => node.client.readContract({ ...read, functionName: "latestRoundData" });
  const [id, answer, observed, recorded] = await latest();
  const round = id & (2n ** 64n - 1n); // the proxy's id has the phase above the aggregator's own number
  const now = packedRound(answer, observed, recorded);
  for (let slot = 0n; slot < 64n; slot++) {
    const index = roundSlot(round, slot);
    if ((await node.client.getStorageAt({ address: aggregator, slot: index })) !== now) continue;
    const price = moved(answer, moveBps);
    const value = packedRound(price, at - 13n, at);
    await node.test.setStorageAt({ address: aggregator, index, value });
    const [sameId, sameAnswer, , updatedAt] = await latest();
    if (sameId === id && sameAnswer === price && updatedAt === at) return;
    throw new Error(`the feed ${feed} does not answer with the round that was written`);
  }
  throw new Error(`the newest round of the feed ${feed} is not where its aggregator keeps rounds`);
}

// ---------------------------------------------------------------------------------------------------------------- the costs

/** What the keeper sends on a trading day. */
const KEEPER_CALLS: ReadonlySet<string> = new Set([
  ...[
    "listDay",
    "settleClose",
    "settleMarkets",
    "distribute",
    "claimMany",
    "sweep",
    "processQueue",
  ],
]);
type Cost = { count: number; gas: bigint; data: Hex[] };
/** What the accounts of the launch spend, measured: the gas of each transaction, and what Base takes for posting its data. */
class Costs {
  readonly #all = new Map<string, Cost>();
  readonly #largest = new Map<string, bigint>();
  add(who: string, gas: bigint, data: Hex): void {
    const own = this.#all.get(who) ?? { count: 0, gas: 0n, data: [] };
    this.#all.set(who, { count: own.count + 1, gas: own.gas + gas, data: [...own.data, data] });
    this.largest(`a transaction of the ${who}`, gas);
  }
  largest(what: string, gas: bigint): void {
    if (gas > (this.#largest.get(what) ?? 0n)) this.#largest.set(what, gas);
  }
  /** Every transaction that an account has sent on the copy, from its nonces. */
  async sentBy(client: PublicClient, who: string, sender: Address): Promise<void> {
    const sent = await client.getTransactionCount({ address: sender });
    const head = await client.getBlockNumber({ cacheTime: 0 });
    let after: bigint | undefined;
    for (let nonce = 0; nonce < sent; nonce++) {
      const { hash, block } = await findTransaction(client, sender, nonce, head, after);
      after = block - 1n;
      const [{ input }, { gasUsed }] = await Promise.all([
        client.getTransaction({ hash }),
        client.getTransactionReceipt({ hash }),
      ]);
      this.add(who, gasUsed, input);
    }
  }
  /** `price` is the gas price of the real chain when the copy was made. */
  async lines(client: PublicClient, price: bigint): Promise<string[]> {
    const lines = [
      `costs at ${formatGwei(price)} gwei for the gas, the price of the real chain at the start:`,
    ];
    for (const [who, { count, gas, data }] of this.#all) {
      const posting = await dataFee(client, data);
      lines.push(
        `  ${who.padEnd(9)} ${count} transactions, ${gas} gas, ${formatEther(gas * price)} ETH and ${formatEther(posting)} ETH for posting the data`,
      );
    }
    for (const [what, gas] of this.#largest)
      lines.push(`  the largest: ${what} used ${gas} gas, of ${TRANSACTION_GAS} that one may use`);
    return lines;
  }
}

// ----------------------------------------------------------------------------------------------------------- the rehearsal

export type DryRun = {
  /** The chain to copy, and a node with its past state. */
  upstream: string;
  archive?: string | undefined;
  /** A second public node, for when the first one does not answer. */
  spare?: string | undefined;
  archiveLimit?: number;
  manifest?: string;
  /** The deploy loses its connection after so many transactions. */
  stopAfter?: number;
  /** A free port of this computer for the copy. */
  port?: number;
  /** When the timelock gets its final delay: in the proposal that opens deposits, or in one of its own at the end. */
  finalDelay?: "with-opening" | "later";
  /** Every command goes through a limit of so many requests a second, as Base's public node has one. */
  limit?: number;
  /** Without a manifest: the launch day. Otherwise it is the next one that can still be prepared. */
  day?: string;
  /** Without a manifest: the example's stocks that are listed at first. The others join at the end, one after the other. */
  stocks?: readonly string[];
  print: (line: string) => void;
  writeRound?: WriteRound;
  /** What is asked of the real chain before the copy is used. Tests have no such chain and give their own answers. */
  real?: Real;
};
export type Real = {
  outside: (client: PublicClient, m: CompleteManifest) => Promise<Outside[]>;
  stocks: (client: PublicClient, m: CompleteManifest) => Promise<StockValues[]>;
};
const tokenAbi = parseAbi([
  "function symbol() view returns (string)",
  "function uiMultiplier() view returns (uint256)",
  "function newUIMultiplier() view returns (uint256)",
  "function effectiveAt() view returns (uint256)",
]);
/** The answers of the real tokens, which the mocks then give. */
const readStocks: Real["stocks"] = (client, m) =>
  Promise.all(
    Object.values(m.assets).map(async ({ token }) => {
      const at = { address: token, abi: tokenAbi } as const;
      const [symbol, uiMultiplier, newUIMultiplier, effectiveAt] = await Promise.all([
        client.readContract({ ...at, functionName: "symbol" }),
        client.readContract({ ...at, functionName: "uiMultiplier" }),
        client.readContract({ ...at, functionName: "newUIMultiplier" }),
        client.readContract({ ...at, functionName: "effectiveAt" }),
      ]);
      return { token, symbol, uiMultiplier, newUIMultiplier, effectiveAt };
    }),
  );
const REAL: Real = { outside: outsideFindings, stocks: readStocks };

const clockText = (ts: number, timeZone: string) =>
  new Date(ts * 1_000).toLocaleString("en-GB", {
    ...{ timeZone, weekday: "short", hour: "2-digit", minute: "2-digit" },
  });
const timeOf = (ts: number) =>
  `${clockText(ts, "America/New_York")} ET, ${clockText(ts, "UTC")} UTC`;
function equal<T>(what: string, got: T, wanted: T): void {
  if (got !== wanted) throw new Error(`${what}: ${got}, and ${wanted} was expected`);
}

export async function dryRun(options: DryRun): Promise<void> {
  const { upstream, spare, archive, archiveLimit = 2_000, print, port = PORT } = options;
  const stopAfter = options.stopAfter ?? 1 + Math.floor(Math.random() * 11);
  const folder = mkdtempSync(join(tmpdir(), "closari-dry-run-"));
  mkdirSync(dirname(LOG), { recursive: true });
  writeFileSync(LOG, "");
  const log = (line = "") => appendFileSync(LOG, `${line}\n`);
  /** What a person would do by hand or see elsewhere, in brackets: it is no output of a command. */
  const aside = (line: string) => log(`  [${line}]`);

  const relay = startRelay({
    // Its own pace: what a public node refuses for the rate is asked again there, and not taken for an answer.
    upstream: paced(upstream),
    ...{ spare, archive, limit: archiveLimit },
  });
  let node: Local | undefined;
  const toStop: (() => unknown)[] = [];
  let step = "the copy of the chain";
  try {
    node = await startLocalBase(port, { url: relay.url, print: log });
    const { client, test } = node;
    const copy = node;
    const latest = await client.getBlock();
    const began = Number(latest.timestamp);
    print(`a copy of Base at block ${latest.number}, ${timeOf(began)}`);
    const upstreamClient = createPublicClient({ transport: patient(relay.url) }) as PublicClient;
    const [gasPrice, costs] = [await upstreamClient.getGasPrice(), new Costs()];

    const now = async () => Number((await client.getBlock()).timestamp);
    /** Moves the copy's clock, never back. */
    const clock = async (to: number) => {
      if (to <= (await now())) return;
      await test.setNextBlockTimestamp({ timestamp: BigInt(to) });
      await test.mine({ blocks: 1 });
    };
    const stage = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
      step = what;
      log(`\n${"=".repeat(100)}\n${what}\n${timeOf(await now())}\n${"=".repeat(100)}`);
      const from = Date.now();
      const done = await run();
      print(`ok   ${what} (${Math.round((Date.now() - from) / 1_000)} s)`);
      return done;
    };

    // ------------------------------------------------------------------ the commands
    const gate = options.limit ? limited(copy.rpc, options.limit) : undefined;
    toStop.push(() => gate?.stop());
    const door = gate?.rpc ?? copy.rpc;
    if (gate) print(`every command goes through a limit of ${options.limit} requests a second`);
    const env: Record<string, string | undefined> = {
      ...process.env,
      // A node of this computer is asked without a pace; behind the limit the commands keep the one of the live chain.
      ...(gate ? { RPC_PACE: "18" } : {}),
      ...{ [RPC]: door, [`${RPC}_ARCHIVE`]: undefined, [SECOND_RPC]: undefined, NO_COLOR: "1" },
      ...REHEARSED,
    };
    /**
     * Runs a command as a person types it, and logs what it says. A phrase that it asks for is typed as it stands there. An
     * exit code other than `code` stops the rehearsal.
     */
    const type = async (
      command: string[],
      { code = 0, rpc }: { code?: number; rpc?: string } = {},
    ) => {
      const shown = command
        .filter((word) => word !== "--silent")
        .map((word) => (/[ "$]/.test(word) ? `"${word}"` : word));
      log(`\n$ ${shown.join(" ")}`);
      const p = Bun.spawn(command, {
        ...{ cwd: ROOT, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        env: rpc ? { ...env, [RPC]: rpc } : env,
      });
      let text = "";
      let typed = false;
      const read = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
          const part = decoder.decode(chunk, { stream: true });
          text += part;
          appendFileSync(LOG, part);
          const phrase = typed ? null : /type: (.+)\n/.exec(text)?.[1];
          if (!phrase) continue;
          typed = true;
          log(phrase);
          p.stdin.write(`${phrase}\n`);
          p.stdin.flush();
        }
      };
      await Promise.all([read(p.stdout), read(p.stderr)]);
      const ended = await p.exited;
      if (ended !== code)
        throw new Error(
          `${command.join(" ")} ended with ${ended}, and ${code} was expected:\n${text.trim().split("\n").slice(-25).join("\n")}`,
        );
      return text;
    };
    const bun = (command: string, ...args: string[]) =>
      type(["bun", "run", "--silent", `launch:${command}`, ...args]);
    const expects = (text: string, ...parts: (string | RegExp)[]) => {
      for (const part of parts)
        if (typeof part === "string" ? !text.includes(part) : !part.test(text))
          throw new Error(`the output has no ${part}`);
    };

    /** A file goes through a Safe as in its app, with as many owners as it needs. */
    const execute = async (safe: Multisig, file: string, shown: string) => {
      const { transactions } = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as BuilderFile;
      const calls = transactions.map(callOf);
      const receipt = await copy.execFile(safe, calls, shown);
      costs.largest("a multisig's transaction", receipt.gasUsed);
      aside(
        `${safe.threshold} owners of ${safe.address} signed ${file} in Safe's app, and one executed it: ${receipt.gasUsed} gas`,
      );
      return receipt;
    };
    /** The movement of the runbook: write the file, read it on a signer's computer, sign it, execute it. */
    const sign = async (...what: string[]) => {
      const written = await bun("batch", ...what);
      const file = /^file {12}(\S+)$/m.exec(written)?.[1] ?? "";
      const address = /^signed by {7}the \w+ multisig, (0x\w{40})$/m.exec(written)?.[1];
      const safe = Object.values(m.multisigs).find((s) => s.address === address);
      if (!file || !safe) throw new Error("the command names no file or no multisig");
      // A rehearsal's file ends launch:read with 1: nobody signs one outside a rehearsal.
      const nonce = /^every signer .* --nonce (\d+)$/m.exec(written)?.[1] ?? "";
      const command = ["bun", "run", "--silent", "launch:read", file, "--nonce", nonce];
      const read = await type(command, { code: 1 });
      const compared =
        /^( {3}- |\d+\. |stock |market |calls hash |safeTxHash |domain hash |message hash )/;
      const lines = read.split("\n").filter((l) => compared.test(l));
      if (lines.length < 5) throw new Error("launch:read says nothing");
      expects(written, ...lines);
      const receipt = await execute(safe, file, read);
      return { written, receipt };
    };
    /** The `cast send` line that the command printed, with an account of the node in place of the hardware wallet. */
    const second = async (written: string) => {
      const found = /cast send (0x\w{40}) "\$\(cat (\S+)\)" --chain 8453 --rpc-url/.exec(written);
      if (!found) throw new Error("the command prints no line for the second step");
      const [, to = "", file = ""] = found;
      aside(`anybody: cast send ${to} "$(cat ${file})"`);
      await copy.sendRaw(to as Address, readFileSync(join(ROOT, file), "utf8") as Hex);
    };

    // ------------------------------------------------------------------ the manifest
    let path = options.manifest;
    const makes = path === undefined;
    const raw = completeJson();
    if (!path) {
      const day = options.day ? launchDayOf(options.day, began) : nextLaunchDay(began);
      movedTo(raw, day.iso);
      if (options.stocks)
        raw.assets = Object.fromEntries(
          options.stocks.map((ticker) => {
            if (!raw.assets[ticker]) throw new Error(`the example manifest has no ${ticker}`);
            return [ticker, raw.assets[ticker]];
          }),
        );
      path = join(folder, "manifest.json");
      await clock(day.openTs - DEPLOYED_BEFORE_OPEN - 12 * HOUR);
    } else {
      const { manifest } = readManifest(path);
      const day = launchDayOf(manifest.launchDate, began);
      Object.assign(raw, manifest);
      await clock(day.openTs - DEPLOYED_BEFORE_OPEN - 12 * HOUR);
    }
    const manifestPath = path;
    env.LAUNCH_MANIFEST = manifestPath;
    const roles = ["owner", "guardian", "treasury"] as const;
    if (makes)
      await stage("Before the eve: Safe's own factories make the three multisigs", async () => {
        const versions = { owner: "1.5.0", guardian: "1.4.1", treasury: "1.5.0" } as const;
        for (const role of roles) {
          const version = versions[role];
          raw.multisigs[role].address = await copy.makeSafe(raw.multisigs[role], { version });
          aside(`${role}: a Safe ${version} at ${raw.multisigs[role].address}`);
        }
        writeFileSync(manifestPath, JSON.stringify(raw, null, 2));
      });
    const { manifest, hash: manifestHash } = readManifest(manifestPath);
    print(
      `manifest       sha256 ${manifestHash.slice(2)}${makes ? ", made for this rehearsal" : ""}`,
    );
    let m: CompleteManifest = manifest;
    const session = calendar.sessionFor(m.launchDate) as calendar.Session;
    const { addresses: a } = predict(m.deployer, m.clsr.stakingDeployer);
    const depositor = depositorOf(m);

    const { outside, stocks: stocksOf } = options.real ?? REAL;
    let values: StockValues[] = [];
    await stage(
      "On the real chain: what the contracts build on is as it was reviewed",
      async () => {
        // Multisigs that were made on the copy are not on the real chain.
        const found = (await outside(upstreamClient, m)).filter(
          ({ item }) => !(makes && item.endsWith("multisig")),
        );
        for (const line of outsideLines(found)) log(line);
        const problem = outsideProblem(found);
        if (problem) throw new Error(problem);
        values = await stocksOf(upstreamClient, m);
        for (const { token, symbol, uiMultiplier } of values)
          aside(`${symbol} at ${token} answers the multiplier ${uiMultiplier}: its mock will too`);
      },
    );
    await stage("Optional, before the eve: every signer tries a practice Safe", async () => {
      for (const role of roles) {
        const { owners, threshold } = m.multisigs[role];
        const safe = await copy.makeSafe({ owners, threshold }, { version: PRACTICE[role] });
        const text = await bun("batch", "--try", "--safe", safe);
        expects(text, "accepts this Safe", `those of the ${role} multisig`);
        const file = /^file {12}(\S+)$/m.exec(text)?.[1] ?? "";
        const read = await bun("read", file, "--nonce", "0");
        for (const name of ["calls hash", "safeTxHash", "domain hash", "message hash"])
          expects(text, new RegExp(`^${name} .+$`, "m").exec(read)?.[0] ?? `line of the ${name}`);
        await execute({ address: safe, owners, threshold }, file, read);
      }
    });
    await stage("Before the eve: the manifest and the prediction", async () => {
      await bun("manifest", "--check", manifestPath);
      const text = await bun("predict", "--spare", SPARE);
      expects(text, a.pool, "wrote contracts/deployments/local/8453.predicted.json");
      aside("the prediction is committed and pushed, and CI is green on that commit");
    });

    // ------------------------------------------------------------------ Sunday
    await clock(session.openTs - DEPLOYED_BEFORE_OPEN);
    await test.setBalance({ address: m.deployer, value: 10n ** 19n });
    const count = (address: Address) => client.getTransactionCount({ address });
    const SEND = ["bun", "run", "--silent", "launch:deploy", "--broadcast", "--unlocked"];
    await stage("Step 1: the deploy is simulated", async () => {
      expects(await bun("deploy"), "simulated only: nothing was sent");
    });
    await stage(
      `Step 2: the deploy, whose connection breaks after transaction ${stopAfter} of ${STEPS.length}`,
      async () => {
        const wire = cutAfter(door, stopAfter);
        try {
          const text = await type(SEND, { code: 1, rpc: wire.rpc });
          expects(text, `${stopAfter} of ${STEPS.length}`, "--continue");
        } finally {
          wire.stop();
        }
        equal("the transactions of the deployer", await count(m.deployer), stopAfter);
      },
    );
    await stage("Step 2: the deploy goes on with --continue", async () => {
      expects(await type([...SEND, "--continue"]), "the record is written");
      equal("the transactions of the deployer", await count(m.deployer), STEPS.length);
    });
    await stage("Step 3: what was deployed is what the manifest says", async () => {
      const text = await type(["bun", "run", "--silent", "launch:post-deploy"], { code: 1 });
      expects(text, "STOP: the view of", "is not made yet");
      expects(await bun("code"), "contracts have the code of this build");
      expects(
        await bun("verify"),
        `${STEPS.length - 1 + Object.keys(m.assets).length} requests are right. Nothing was sent`,
      );
      await type(["bun", "run", "--silent", "launch:verify", "--send"], { code: 1 });
    });

    await stage("Step 3: the setup waits for the guardian and for the views", async () => {
      const text = await type(["bun", "run", "--silent", "launch:batch", "--setup"], { code: 1 });
      expects(text, "listing is OPEN on the chain", "--guardian-start");
    });
    const viewsSent = await count(m.deployer);
    await stage("Step 3: the views, with MOCKS of the stock tokens and their factory", async () => {
      await copy.mockStocks(values);
      aside("from here on the stock tokens and their factory on the copy are mocks");
      const send = ["bun", "run", "--silent", "launch:views", "--broadcast", "--unlocked"];
      const wire = cutAfter(door, 1);
      try {
        await type(send, { code: 1, rpc: wire.rpc });
      } finally {
        wire.stop();
      }
      equal("the views after the connection broke", (await count(m.deployer)) - viewsSent, 1);
      expects(await type(send), "every stock has its view");
      equal("the transactions for the views", (await count(m.deployer)) - viewsSent, values.length);
      const { views } = readDeployment(LOCAL_DEPLOYED_PATH);
      m = byViews(m, views);
      expects(await bun("code"), `${STEPS.length - 1 + values.length} contracts have the code`);
      // Once for the views alone, and once for everything.
      expects(await bun("post-deploy"), "1 checks of the chain passed", "not checked: staking");
    });
    await costs.sentBy(client, "deployer", m.deployer);

    /**
     * A call of anybody. A refusal stops the rehearsal with the contract's reason.
     */
    const act = async (
      address: Address,
      abi: Abi,
      functionName: string,
      args: readonly unknown[] = [],
      from?: Address,
    ) => {
      const call = { address, abi, functionName, args, ...(from ? { account: from } : {}) };
      await client.simulateContract(call as never).catch((e: Error) => {
        throw new Error(`${functionName} at ${address}: ${e.message}`);
      });
      const receipt = await copy.send(address, abi, functionName, args, from);
      if (KEEPER_CALLS.has(functionName))
        costs.add("keeper", receipt.gasUsed, encodeFunctionData({ abi, functionName, args }));
      if (functionName === "buyWithAuthorization")
        costs.add("relayer", receipt.gasUsed, encodeFunctionData({ abi, functionName, args }));
      if (functionName === "buy")
        costs.add("trade", receipt.gasUsed, encodeFunctionData({ abi, functionName, args }));
      return receipt;
    };
    const usdgAt = { address: PINNED.usdg.address, abi: iUSDGAbi as Abi } as const;
    /** Gives an account real USDC on the copy: its balance is written where the token keeps it. */
    const deal = async (to: Address, assets: bigint, who: string) => {
      const params = [to, usdgAt.address, toHex(assets)];
      await test.request({ method: "anvil_dealERC20", params } as never).catch(() => {});
      if ((await copy.usdgOf(to)) !== assets) await fromHolder(to, assets);
      equal(`the USDC of ${to}`, await copy.usdgOf(to), assets);
      aside(`${who} has ${usdc(assets)}`);
    };
    /** The other way: an account that has enough of it on the real chain sends it on the copy. */
    const fromHolder = async (to: Address, assets: bigint) => {
      const had = await copy.usdgOf(to);
      const missing = assets - had;
      const logs = await client.getLogs({
        address: usdgAt.address,
        event: parseAbi([
          "event Transfer(address indexed from, address indexed to, uint256 value)",
        ])[0],
        fromBlock: latest.number - 5_000n,
        toBlock: latest.number,
      });
      const seen = [...new Set(logs.flatMap(({ args }) => [args.to, args.from]))];
      for (const holder of seen) {
        if (!holder || holder === to || (await copy.usdgOf(holder)) < missing) continue;
        await test.setBalance({ address: holder, value: 10n ** 18n });
        await act(usdgAt.address, usdgAt.abi, "transfer", [to, missing], holder);
        return;
      }
      throw new Error(`no account with ${usdc(missing)} was found on the chain`);
    };
    await deal(depositor, 20_000_000n, "the depositor");
    const simulated = async (
      address: Address,
      abi: Abi,
      functionName: string,
      args: readonly unknown[],
      account?: Address,
    ) =>
      client
        .simulateContract({ address, abi, functionName, args, ...(account ? { account } : {}) })
        .then(
          () => null,
          (e: Error) => e.message,
        );
    /** Only this refusal counts: another failure would prove nothing. */
    const refused = async (error: string, ...call: Parameters<typeof simulated>) => {
      const message = await simulated(...call);
      if (!message?.includes(error))
        throw new Error(
          `${error} was expected, and the answer is: ${message ?? "it goes through"}`,
        );
      aside(`${call[2]} is refused: ${error}`);
    };
    const factoryAbi = marketFactoryAbi as Abi;
    const stocks = Object.entries(m.assets);
    const anyToken = Object.values(m.assets)[0]?.token as Address;

    await stage("Step 4: the guardian pauses listing, and leaves the known days out", () =>
      sign("--guardian-start"),
    );
    await stage("Step 4: the owner sets everything up in one transaction", async () => {
      const { receipt } = await sign("--setup");
      print(`     it used ${receipt.gasUsed} gas`);
    });
    await stage("Step 4: every value is the manifest's, and no proposal is pending", async () => {
      expects(await bun("post-config"), "no proposal is pending", "listing is paused");
      await refused("ListingIsPaused", a.factory, factoryAbi, "listDay", [anyToken, session.dayId]);
    });

    await stage("Step 5: a test deposit, and a part of it back", async () => {
      await sign("--test-deposit");
      await sign("--test-withdrawal");
    });
    await stage("Step 5: the rest of the money", async () => {
      await deal(depositor, BigInt(m.pool.openingAmount), "the depositor");
      await sign("--fund");
      await deal(m.multisigs.treasury.address, BigInt(m.pool.bountyFund), "the treasury");
      await sign("--bounties");
      const pool = { address: a.pool, abi: housePoolAbi } as const;
      const cash = await client.readContract({ ...pool, functionName: "freeCash" });
      equal("the pool's free cash", cash, BigInt(m.pool.openingAmount));
      expects(await bun("post-config"), "nothing to do");
    });
    // ------------------------------------------------------------------ somebody else's money
    const poolAt = { address: a.pool, abi: housePoolAbi } as const;
    const cap = BigInt(m.pool.depositCap);
    const together = cap > 0n && options.finalDelay !== "later";
    const inForce = `delay           ${timelock.duration(BigInt(together ? m.timelock.delaySeconds : m.timelock.launchDelaySeconds))}, the`;
    const stranger = synthetic(0xa4) as Address;
    /** Two fifths of the team's part, as far as the cap has room. */
    const brings = [
      (BigInt(m.pool.openingAmount) * 2n) / 5n,
      cap - BigInt(m.pool.openingAmount),
    ].reduce((x, y) => (x < y ? x : y));
    const comesIn = (assets: bigint) =>
      [a.pool, housePoolAbi as Abi, "deposit", [assets, stranger, 0n], stranger] as const;
    const sharesOf = (account: Address) =>
      client.readContract({ ...poolAt, functionName: "balanceOf", args: [account] });
    await stage("Step 5: nobody but the treasury can deposit", async () => {
      await test.setBalance({ address: stranger, value: 10n ** 18n });
      await deal(stranger, cap > 0n ? brings : 20_000_000n, "a stranger");
      await act(usdgAt.address, usdgAt.abi, "approve", [a.pool, maxUint256], stranger);
      await refused("NotDepositor", ...comesIn(10_000_000n));
      expects(await bun("pool"), "are closed for everybody but the treasury");
    });
    await stage("A proposal that nobody can explain is found and cancelled", async () => {
      // With equal budgets for both phases there is no such step, and the final delay is as good a proposal.
      const raises = stocks.some(
        ([ticker]) => budgetOf(m, ticker, "canary") !== budgetOf(m, ticker, "launch"),
      );
      const { written } = await sign(...(raises ? ["--budgets", "launch"] : ["--final-delay"]));
      const id = /Proposal (0x\w{64})/.exec(written)?.[1] ?? "";
      const text = await type(["bun", "run", "--silent", "launch:post-config"], { code: 1 });
      expects(text, "1 PROPOSAL PENDING", `--cancel ${id}`);
      await sign("--cancel", id);
      expects(await bun("post-config"), "no proposal is pending");
    });
    if (cap > 0n) {
      await stage("Step 5: the owner opens deposits, and they open one hour later", async () => {
        const { written } = await sign(
          ...["--deposit-cap", String(cap / 1_000_000n)],
          ...(together ? ["--with-final-delay"] : []),
        );
        expects(await bun("pool"), "THIS CAN CHANGE", "opens them up to");
        await refused("NotDepositor", ...comesIn(10_000_000n));
        await clock((await now()) + m.timelock.launchDelaySeconds + 1);
        await second(written);
        const text = await bun("post-config");
        expects(text, "no proposal is pending", "are open for everybody up to", inForce);
      });
      await stage("A stranger deposits, and not more than the cap allows", async () => {
        const value = await client.readContract({ ...poolAt, functionName: "navDeposit" });
        await refused("DepositCapReached", ...comesIn(cap - value + 1n));
        const [address, abi, name, args, from] = comesIn(brings);
        await act(address, abi, name, args, from);
        aside(`the stranger has ${usdc(await sharesOf(stranger))} in shares, for ${usdc(brings)}`);
        expects(await bun("pool"), "whose money", "belong to others", "nothing to do");
      });
    }
    const { at: listedAt, afterBell } = listingOf(session);
    await clock(listedAt - 25 * 60);
    const waits = afterBell ? "the bell of the eve has not rung" : "the feeds still stand";
    await stage(`Step 7: the guardian resumes listing, and ${waits}`, async () => {
      const { written } = await sign("--resume");
      expects(written, inForce);
      const why = afterBell ? "TooEarly" : "ReferenceStale";
      await refused(why, a.factory, factoryAbi, "listDay", [anyToken, session.dayId]);
    });

    // ------------------------------------------------------------------ the launch day
    await clock(listedAt);
    const write = async (
      at: number,
      moveOf: (ticker: string, bandBps: number) => number = () => 0,
    ) => {
      for (const [ticker, { clFeed, tieBandBps }] of stocks) {
        const bps = moveOf(ticker, tieBandBps);
        await (options.writeRound ?? writeRound)(copy, clFeed, BigInt(at), bps);
        aside(
          `the feed of ${ticker} wrote its real price${bps ? `, moved by ${bps / 100}%,` : ""} at ${timeOf(at)}`,
        );
      }
    };
    const markets: Address[] = [];
    const goes = afterBell ? "the bell has rung" : "the feeds write again";
    await stage(`Step 7: ${goes}, and anybody lists the launch day`, async () => {
      await write(listedAt - WRITTEN_BEFORE_LISTING);
      const wanted = m.template.strikeBps.length + (m.template.edgeBps.length ? 1 : 0);
      for (const [ticker, { token }] of stocks) {
        const args = [token, session.dayId] as const;
        const problem = await simulated(a.factory, factoryAbi, "listDay", [...args]);
        if (problem) throw new Error(`${ticker} cannot be listed: ${problem}`);
        await act(a.factory, factoryAbi, "listDay", args);
        const read = { address: a.factory, abi: marketFactoryAbi } as const;
        const made = await client.readContract({ ...read, functionName: "marketsOf", args });
        const { refPrice8 } = await client.readContract({ ...read, functionName: "dayInfo", args });
        equal(`the markets of ${ticker}`, made.length, wanted);
        aside(`${ticker} at ${Number(refPrice8) / 1e8} USD: ${made.join(", ")}`);
        markets.push(...made);
      }
      expects(await bun("pool"), "nothing to do", "are in open markets");
    });

    const traders = [synthetic(0xa1), synthetic(0xa2)] as [Address, Address];
    const marketAbi = lMSRMarketAbi as Abi;
    // One market has to end from its price, and with more than one stock the last one ends as a tie.
    const voided = markets.length > (stocks.length > 1 ? 2 : 1) ? markets[0] : undefined;
    const open = markets.filter((market) => market !== voided);
    /** A tenth of the shares that move a price by a lot: a trade is as large as the market allows, whatever its budget. */
    const sizeOf = async (market: Address): Promise<bigint> => {
      const read = { address: market, abi: lMSRMarketAbi, functionName: "config" } as const;
      return (await client.readContract(read)).bWad / 10n ** 13n;
    };
    /** What a trader brings: every share costs less than 1 USDC, and the fee is on top. */
    const bring =
      largest([BigInt(m.canary.budgetAbove), BigInt(m.canary.budgetRange)]) *
      BigInt(markets.length);
    const order = (side: "buy" | "sell", outcome: number, shares: bigint, limit: bigint) =>
      ({ side, args: [outcome, shares, limit, BigInt(session.closeTs), depositor] }) as const;
    await stage("Trades with real USDC in every market", async () => {
      for (const [i, trader] of traders.entries()) {
        await test.setBalance({ address: trader, value: 10n ** 18n });
        await deal(trader, bring, `trader ${i + 1}`);
        for (const market of markets) {
          await act(usdgAt.address, usdgAt.abi, "approve", [market, maxUint256], trader);
          const size = await sizeOf(market);
          const { side, args } = order("buy", i, size, size);
          await act(market, marketAbi, side, args, trader);
        }
      }
      const [market] = open as [Address];
      const { side, args } = order("sell", 0, (await sizeOf(market)) / 4n, 0n);
      await act(market, marketAbi, side, args, traders[0]);
      for (const trader of traders)
        aside(`${trader} has ${usdc(await copy.usdgOf(trader))} left and holds shares`);
      expects(await bun("pool"), tradedMarkets(BigInt(markets.length)), "nothing to do");
    });
    /** Has a key of its own, made for this run: it signs, and pays nothing for gas. */
    const signerKey = generatePrivateKey();
    const signer = privateKeyToAccount(signerKey).address;
    await stage("A signed trade that somebody else sends, as the relayer does", async () => {
      const [market] = open as [Address];
      const shares = await sizeOf(market);
      await deal(signer, shares, "the signer");
      const deadline = BigInt(session.openTs);
      const intent = {
        ...{ market, owner: signer, outcome: 0, shares, maxTotal: shares, deadline },
        ...{ builder: zeroAddress, salt: toHex(1, { size: 32 }) },
      };
      const domain = await client.readContract({
        ...{ address: usdgAt.address, functionName: "DOMAIN_SEPARATOR" },
        abi: parseAbi(["function DOMAIN_SEPARATOR() view returns (bytes32)"]),
      });
      const payment = hashStruct({
        types: { ReceiveWithAuthorization: RECEIVE_WITH_AUTHORIZATION },
        primaryType: "ReceiveWithAuthorization",
        data: {
          ...{ from: signer, to: market, value: shares },
          ...{ validAfter: 0n, validBefore: deadline, nonce: intentHash(intent) },
        },
      });
      const hash = keccak256(concat(["0x1901", domain, payment]));
      const { r, s, v } = await signHash({ hash, privateKey: signerKey });
      await act(market, marketAbi, "buyWithAuthorization", [
        ...[intent, 0n, deadline, Number(v), r, s],
      ]);
      aside(
        `${signer} signed, another account paid the gas: ${usdc(await copy.usdgOf(signer))} came back`,
      );
    });
    await stage(
      "If the chain stands still: one file by the day voids every open market",
      async () => {
        const before = await test.snapshot();
        await clock(session.openTs - 120);
        const { written } = await sign("--void-day", session.iso);
        expects(written, "The chain stood still before the end of trading", "TELL NOBODY");
        for (const address of markets) {
          const read = { address, abi: lMSRMarketAbi, functionName: "state" } as const;
          equal(`the state of ${address}`, await client.readContract(read), 2);
        }
        await test.revert({ id: before });
        aside("this was tried only: the copy goes back to before it, and the day goes on");
      },
    );
    if (voided)
      await stage(
        "The guardian voids one market, and its reason is published afterwards",
        async () => {
          const { written } = await sign(
            "--void",
            voided,
            "--reason",
            "A rehearsal, nothing happened.",
          );
          expects(
            written,
            "TELL NOBODY",
            "after it is executed, publish this in docs/guardian-voids.md",
          );
        },
      );
    await clock(session.openTs);
    await stage("Trading ends when the session opens", async () => {
      if (cap > 0n) {
        // The day's result is still open, so nobody comes in now. Everybody can ask to get out.
        await refused("DepositsFrozen", ...comesIn(10_000_000n));
        const half = (await sharesOf(stranger)) / 2n;
        await refused(
          "RequestTooSmall",
          a.pool,
          housePoolAbi as Abi,
          "requestWithdraw",
          [1_000n, stranger],
          stranger,
        );
        await act(a.pool, housePoolAbi as Abi, "requestWithdraw", [half, stranger], stranger);
        await refused("MarketsTrading", a.pool, housePoolAbi as Abi, "processQueue", [10n]);
        aside(`the stranger asks for ${usdc(half)} of shares through the queue`);
      }
      const [market] = open as [Address];
      const size = await sizeOf(market);
      const { side, args } = order("buy", 0, size, size);
      await refused("Halted", market, marketAbi, side, [...args]);
    });

    await clock(session.closeTs + 5 * 60 + 5);
    const oracleAbi = settlementOracleAbi as Abi;
    const [next] = calendar.sessionsBetween(
      calendar.isoOf(session.dayId + 1),
      calendar.COVERED_TO,
    ) as [calendar.Session];
    await stage("The bell: the day is settled from the feeds, paid and swept", async () => {
      // The last stock ends right on a strike or an edge, the others away from all of them.
      const [line] = [...m.template.strikeBps, ...m.template.edgeBps] as [number];
      const tied = stocks.length > 1 ? stocks.at(-1)?.[0] : undefined;
      await write(session.closeTs - 40, (ticker, bandBps) =>
        ticker === tied ? line : dayMove(m.template, bandBps),
      );
      for (const [ticker, { token, clFeed }] of stocks) {
        const read = { address: clFeed, abi: feedAbi, functionName: "latestRoundData" } as const;
        const [round, answer] = await client.readContract(read);
        await act(a.oracle, oracleAbi, "settleClose", [token, session.dayId, round]);
        await act(a.oracle, oracleAbi, "settleMarkets", [token, session.dayId, 0n, 99n]);
        aside(`${ticker} settled at ${Number(answer) / 1e8} USD from round ${round}`);
      }
      // Settled is not enough: the next day waits for the sweeps, and for whoever asked to get out.
      const isDue = await client.readContract({ ...poolAt, functionName: "maturedQueuePending" });
      const why = isDue ? "QueuePending" : "SweepsPending";
      await refused(why, a.factory, factoryAbi, "listDay", [anyToken, next.dayId]);
      const ends = { resolved: 0, tie: 0 };
      for (const market of markets) {
        const read = { address: market, abi: lMSRMarketAbi } as const;
        const { edges, budget, priorWad, token } = await client.readContract({
          ...{ ...read, functionName: "config" },
        });
        const { price8 } = await client.readContract({
          ...{ address: a.oracle, abi: settlementOracleAbi, functionName: "closeResult" },
          args: [token, session.dayId],
        });
        const band = BigInt(
          stocks.find(([, s]) => isAddressEqual(s.token, token))?.[1].tieBandBps ?? 0,
        );
        const distance = (edge: bigint) => (price8 > edge ? price8 - edge : edge - price8);
        const isTie =
          market !== voided && edges.some((edge) => distance(edge) * 10_000n <= band * price8);
        const final = await client.readContract({ ...read, functionName: "state" }); // 1 resolved, 2 void
        equal(`the state of ${market}`, final, market === voided || isTie ? 2 : 1);
        if (final === 1) {
          ends.resolved++;
          await act(a.router, feeRouterAbi as Abi, "distribute", [market]);
        }
        if (isTie) {
          ends.tie++;
          const [, reason, paid] = await client.readContract({
            ...read,
            functionName: "finalInfo",
          });
          equal(`the reason of the void of ${market}`, reason, TIE_ZONE);
          equal(`what the tie of ${market} pays`, paid.join(), priorWad.join());
          for (const trader of traders) {
            const [due, fees, ...held] = await Promise.all([
              client.readContract({ ...read, functionName: "claimable", args: [trader] }),
              client.readContract({ ...read, functionName: "feesPaid", args: [trader] }),
              ...priorWad.map((_, outcome) =>
                client.readContract({ ...read, functionName: "shares", args: [trader, outcome] }),
              ),
            ]);
            const worth = held.reduce(
              (sum, shares, i) => sum + (shares * (priorWad[i] as bigint)) / 10n ** 18n,
              fees,
            );
            // Rounded down once for all outcomes or for each.
            if (due < worth || due > worth + BigInt(held.length))
              throw new Error(
                `the tie of ${market} owes ${trader} ${usdc(due)}, and its shares at the opening prices with the fees are ${usdc(worth)}`,
              );
          }
        }
        await act(market, marketAbi, "claimMany", [
          market === open[0] ? [...traders, signer] : traders,
        ]);
        const cash = () =>
          client.readContract({ address: a.pool, abi: housePoolAbi, functionName: "freeCash" });
        const before = await cash();
        await act(market, marketAbi, "sweep");
        const back = (await cash()) - before;
        // A void rounds up what it keeps for each outcome: some millionths of a USDC can stay.
        if (isTie && back + BigInt(priorWad.length) < budget)
          throw new Error(
            `the tie of ${market} gave the pool ${usdc(back)} back, of ${usdc(budget)}`,
          );
        aside(
          `${market} ${isTie ? "ended as a tie at its opening prices" : final === 1 ? "is resolved" : "is void"}: ${usdc(back)} of its budget of ${usdc(budget)} came back`,
        );
      }
      if (ends.resolved === 0 || (tied && ends.tie === 0))
        throw new Error(`${ends.resolved} markets were resolved and ${ends.tie} ended as a tie`);
      for (const [i, trader] of traders.entries())
        aside(
          `trader ${i + 1} ends the day with ${usdc(await copy.usdgOf(trader))} of ${usdc(bring)}`,
        );
      const pool = { address: a.pool, abi: housePoolAbi } as const;
      equal(
        "what is left in open markets",
        await client.readContract({ ...pool, functionName: "reserved" }),
        0n,
      );
      expects(await bun("post-config"), "a file of launch:batch", "the pool holds");
    });

    /** The shares whose way out leaves the pool a twentieth under what it has to hold. */
    const sharesUnderTheMark = async (): Promise<string> => {
      const pool = { address: a.pool, abi: housePoolAbi } as const;
      const [cash, supply] = await Promise.all([
        client.readContract({ ...pool, functionName: "freeCash" }),
        client.readContract({ ...pool, functionName: "totalSupply" }),
      ]);
      const budgets = {
        budgetAbove: BigInt(m.canary.budgetAbove),
        budgetRange: BigInt(m.canary.budgetRange),
      };
      const needs = poolNeeded(
        m.template,
        stocks.map(() => budgets),
        m.pool.limits,
      );
      const mark = largest([needs.afterWorstDay, needs.forLastStock]);
      return formatUnits(((cash - (mark * 19n) / 20n) * supply) / cash, 6);
    };
    if (cap > 0n) {
      await stage("The stranger gets the money out, by the queue and at once", async () => {
        const start = await copy.usdgOf(stranger);
        const read = async () => {
          const [nav, supply] = await Promise.all([
            client.readContract({ ...poolAt, functionName: "navInstant" }),
            client.readContract({ ...poolAt, functionName: "totalSupply" }),
          ]);
          return (shares: bigint) => (shares * nav) / supply;
        };
        const queued = await client.readContract({ ...poolAt, functionName: "queuedShares" });
        const byQueue = (await read())(queued);
        await act(a.pool, housePoolAbi as Abi, "processQueue", [10n]);
        equal("what the queue pays the stranger", (await copy.usdgOf(stranger)) - start, byQueue);
        const rest = await sharesOf(stranger);
        const gross = (await read())(rest);
        const fee = (gross * BigInt(m.pool.limits.exitFeeBps) + 9_999n) / 10_000n;
        await act(a.pool, housePoolAbi as Abi, "withdrawInstant", [rest, stranger, 0n], stranger);
        const out = (await copy.usdgOf(stranger)) - start;
        equal("what the stranger gets in all", out, byQueue + gross - fee);
        equal("the stranger's shares", await sharesOf(stranger), 0n);
        aside(
          `the stranger put in ${usdc(brings)} and has ${usdc(out)} back, after the day and the exit fee`,
        );
      });
      await stage("The guardian closes deposits at once", async () => {
        await sign("--close-deposits");
        await refused("NotDepositor", ...comesIn(10_000_000n));
        expects(await bun("pool"), "are closed for everybody but the treasury");
      });
    }
    await stage("Swept and paid out, the pool has room again: the next day is listed", async () => {
      const before = await test.snapshot();
      const read = { address: a.factory, abi: marketFactoryAbi } as const;
      let made = 0;
      for (const [ticker, { token }] of stocks) {
        const args = [token, next.dayId] as const;
        if (await client.readContract({ ...read, functionName: "isSkipped", args })) {
          aside(`${ticker} is left out on ${next.iso}`);
          continue;
        }
        await act(a.factory, factoryAbi, "listDay", args);
        made += (await client.readContract({ ...read, functionName: "marketsOf", args })).length;
      }
      if (!made) throw new Error(`nothing was listed for ${next.iso}`);
      const out = await client.readContract({ ...poolAt, functionName: "reserved" });
      equal(`the budgets of ${next.iso}`, out, BigInt(m.canary.budgetAbove) * BigInt(made));
      expects(await bun("pool"), "nothing to do", "are in open markets");
      await test.revert({ id: before });
      aside(`${made} markets for ${next.iso}. The copy goes back to before them`);
    });
    await stage("Step 8: the pool falls under its mark, and is topped up", async () => {
      expects(await bun("pool"), "nothing to do");
      await sign("--withdraw", await sharesUnderTheMark());
      const text = await bun("pool");
      expects(text, "Top up");
      const amount = /--top-up (\d+)$/m.exec(text)?.[1];
      if (!amount) throw new Error("the tool names no amount");
      await deal(depositor, BigInt(amount) * 1_000_000n, "the depositor");
      await sign("--top-up", amount);
      expects(await bun("pool"), "nothing to do");
    });
    const last = together
      ? "The final delay is in force since the pool was opened"
      : "The final delay: proposed, and executed one hour later";
    await stage(last, async () => {
      if (!together) {
        const { written } = await sign("--final-delay");
        await clock((await now()) + m.timelock.launchDelaySeconds + 1);
        await second(written);
      }
      expects(await bun("post-config", "--delay", "final"), "no proposal is pending");
    });
    // Those that are pinned and not in the launch list: they are prepared to join.
    const late = Object.keys(pinnedAssets.assets)
      .filter((ticker) => !(ticker in m.assets) && !pinnedAssets.tickers.includes(ticker))
      .map((ticker) => [ticker, stockEntry(ticker) as CompleteManifest["assets"][string]] as const);
    for (const [ticker, asset] of late)
      await stage(`Later: ${ticker} joins, with its view and one batch of the owner`, async () => {
        const before = readManifest(env.LAUNCH_MANIFEST).manifest;
        const own = { budgetAbove: m.canary.budgetAbove, budgetRange: m.canary.budgetRange };
        const more = { ...before, assets: { ...before.assets, [ticker]: { ...asset, ...own } } };
        const added = join(folder, `with-${ticker}.json`);
        writeFileSync(added, JSON.stringify(more, null, 2));
        env.LAUNCH_MANIFEST = added;
        const joins = await stocksOf(upstreamClient, { ...m, assets: { [ticker]: asset } });
        await copy.mockStocks(joins);
        values.push(...joins);
        const correct = ["bun", "run", "--silent", "launch:batch", "--correct", "canary"];
        expects(await type(correct, { code: 1 }), `the view of ${ticker} is not made yet`);
        // Anybody can make a view: the deployer is retired by now.
        const helper = synthetic(0xa5);
        await test.setBalance({ address: helper as Address, value: 10n ** 18n });
        const made = await bun("views", "--from", helper, "--broadcast", "--unlocked");
        expects(made, "every stock has its view", "the record of the deploy has the new view");
        const { written } = await sign("--correct", "canary");
        expects(written, `stock           ${ticker}, Coinbase's token`, "made by our hub: yes");
        const sets = written.split("\n").filter((l) => /^ {3}- (?!IN ALL)/.test(l));
        equal("the settings that this changes", sets.length, 1);
        // The final delay is in force by now, whichever way it came.
        await clock((await now()) + m.timelock.delaySeconds + 1);
        await second(written);
        expects(await bun("post-config"), "no proposal is pending");
        expects(await bun("code"), `${STEPS.length - 1 + values.length} contracts have the code`);
      });
    for (const line of await costs.lines(client, gasPrice)) print(line);
    if (gate) print(`the limit refused ${gate.refused()} requests, and every command went through`);
    print(
      `MOCKED, not real: the stock tokens ${values.map(({ symbol }) => symbol).join(", ")} and the factory behind them`,
    );
    print("the whole launch went through on a copy of the live chain");
  } catch (e) {
    print(`FAIL ${step}`);
    log(`\nFAIL ${step}\n${(e as Error).message}`);
    throw e;
  } finally {
    for (const stop of toStop) await stop();
    await node?.stop();
    relay.stop();
    print(
      `the archive node was asked ${relay.archived()} times (limit ${archiveLimit}), of ${relay.total()} calls in all`,
    );
    print(`everything that a person would have seen: ${LOG}`);
    rmSync(folder, { recursive: true, force: true });
    const left = [LOCAL_DEPLOYED_PATH, notedPath(LOCAL_DEPLOYED_PATH), predictedPath(REHEARSED)];
    for (const file of [...left, join(CONTRACTS_DIR, FILES.live, "try.json")])
      rmSync(file, { force: true });
  }
}

const USAGE =
  "usage: RPC_8453=<url> bun run launch:dry-run [--manifest <path>] [--stop-after <1..11>] [--archive-limit <calls>] [--port <port>] [--final-delay <with-opening|later>] [--stocks <NVDA,TSLA>] [--limit <requests a second>] [--day <YYYY-MM-DD>]";
type Asked = Pick<
  DryRun,
  "manifest" | "stopAfter" | "archiveLimit" | "port" | "finalDelay" | "stocks" | "limit" | "day"
>;
export function parseDryRun(argv: readonly string[]): Asked | string {
  const o: Asked = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [option, value = ""] = [argv[i], argv[i + 1]];
    if (option === "--manifest" && value) o.manifest = value;
    else if (option === "--stop-after" && /^([1-9]|1[01])$/.test(value))
      o.stopAfter = Number(value);
    else if (option === "--archive-limit" && /^\d{1,6}$/.test(value))
      o.archiveLimit = Number(value);
    else if (option === "--port" && /^[1-9]\d{3,4}$/.test(value)) o.port = Number(value);
    else if (option === "--final-delay" && (value === "with-opening" || value === "later"))
      o.finalDelay = value;
    else if (option === "--stocks" && /^[A-Z.]+(,[A-Z.]+)*$/.test(value))
      o.stocks = value.split(",");
    else if (option === "--day" && /^\d{4}-\d\d-\d\d$/.test(value)) o.day = value;
    else if (option === "--limit" && /^[1-9]\d{0,3}$/.test(value)) o.limit = Number(value);
    else return USAGE;
  }
  return o;
}

if (import.meta.main) {
  const parsed = parseDryRun(process.argv.slice(2));
  const { RPC_8453: upstream, RPC_8453_ARCHIVE: archive } = process.env;
  if (typeof parsed === "string") {
    complain(parsed);
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      if (!upstream) throw new Error("RPC_8453 is not set: there is no chain to copy");
      await dryRun({ upstream, spare: process.env[SECOND_RPC], archive, print: say, ...parsed });
      return true;
    });
}
