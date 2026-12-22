// The calls of the launch that a multisig signs, and the files that Safe's Transaction Builder opens (M8 spec §8.3).
// make-batch.ts is the command: it reads the chain, tries each batch on a copy of it and writes the files.
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iUSDGAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddress,
  isAddressEqual,
  keccak256,
  parseUnits,
  stringToHex,
  zeroHash,
} from "viem";
import { type CompleteManifest, launchSessions, PINNED } from "./input.ts";
import { depositorOf } from "./manifest.ts";
import type { Addresses } from "./predict.ts";
import { reasonHash, reasonProblem } from "./void.ts";

/** ERC-7821 with an optional second part, which holds a predecessor and a salt (solady's Timelock). */
export const MODE: Hex = "0x0100000000007821000100000000000000000000000000000000000000000000";

const PLAIN = [
  "setup",
  "budgets",
  "final-delay",
  "tiers",
  "test-deposit",
  "test-withdrawal",
  "fund",
  "book",
  "bounties",
  "pause",
  "resume",
] as const;
export type Kind =
  | { name: (typeof PLAIN)[number] }
  | { name: "top-up"; amount: bigint }
  | { name: "void"; markets: Address[]; reason: string };

/** What a batch depends on, read from the chain at one block. */
export type ChainState = {
  /** The timelock's delay. */
  delay: bigint;
  stakingIsLive: boolean;
  pool: {
    supply: bigint;
    navDeposit: bigint;
    navInstant: bigint;
    freeCash: bigint;
    /** USDG that reached the pool by a plain transfer: in its balance, and counted nowhere. */
    unbooked: bigint;
  };
};

export type Transaction = { to: Address; data: Hex };
const send = (to: Address, abi: Abi, functionName: string, args: readonly unknown[]) => ({
  to,
  data: encodeFunctionData({ abi, functionName, args }),
});

// ------------------------------------------------------------------------------------------------- the timelock's calls

type Budgets = "canary" | "launch";
/** The budget of each market of a stock: the manifest has one for all of them. */
export const budgetOf = (m: CompleteManifest, ticker: string, budgets: Budgets): bigint =>
  BigInt(budgets === "canary" ? m.canary.budgetAbove : (m.assets[ticker]?.budgetAbove ?? 0));

const setAssets = (m: CompleteManifest, a: Addresses, budgets: Budgets, tickers: string[]) =>
  tickers.map((ticker) => {
    const asset = m.assets[ticker] as CompleteManifest["assets"][string];
    const { token, clFeed, tickPrice8, tieBandBps, volBps } = asset;
    const budget = budgetOf(m, ticker, budgets);
    const values = { clFeed, tickPrice8, tieBandBps, volBps, listed: true };
    return send(a.allowList, stockTokenAllowListAbi, "setAsset", [
      token,
      { ...values, budgetAbove: budget, budgetRange: budget },
    ]);
  });
const setDelay = (a: Addresses, seconds: number) =>
  send(a.timelock, timelock.timelockAbi, "setMinDelay", [BigInt(seconds)]);
const setTiers = (m: CompleteManifest, a: Addresses) => {
  if (!m.staking.tiers) throw new Error("staking.tiers is null: put the tiers in the manifest");
  return send(a.staking, clsrStakingAbi, "setTiers", [m.staking.tiers.map(BigInt)]);
};

/** The calls that the timelock makes. The setup's last one gives it its delay: whatever follows has to wait. */
export function timelockCalls(
  kind: Kind["name"],
  m: CompleteManifest,
  a: Addresses,
  stakingIsLive: boolean,
): Transaction[] {
  const tickers = Object.keys(m.assets);
  if (kind === "final-delay") return [setDelay(a, m.timelock.delaySeconds)];
  if (kind === "tiers") {
    if (!stakingIsLive) throw new Error("staking is not live: a call to it would do nothing");
    return [setTiers(m, a)];
  }
  if (kind === "budgets") {
    const changed = tickers.filter((t) => budgetOf(m, t, "launch") !== budgetOf(m, t, "canary"));
    return setAssets(m, a, "launch", changed);
  }
  if (kind !== "setup") return [];
  const sessions = launchSessions(m);
  const { maxBudgetBps, maxReservedBps, exitFeeBps } = m.pool.limits;
  const { close, batch, listing } = m.bounties;
  const times = sessions.map((s) => ({ openTs: BigInt(s.openTs), closeTs: BigInt(s.closeTs) }));
  return [
    send(a.calendar, exchangeCalendarAbi, "setSessions", [sessions.map((s) => s.dayId), times]),
    ...setAssets(m, a, "canary", tickers),
    send(a.factory, marketFactoryAbi, "setTemplate", [m.template.strikeBps, m.template.edgeBps]),
    send(a.factory, marketFactoryAbi, "setFees", [
      m.fees.launchPeriod.baseFeeBps,
      m.fees.rampMaxBps,
    ]),
    send(a.oracle, settlementOracleAbi, "setBounties", [BigInt(close), BigInt(batch)]),
    ...(stakingIsLive && m.staking.tiers ? [setTiers(m, a)] : []),
    send(a.pool, housePoolAbi, "setLimits", [maxBudgetBps, maxReservedBps, exitFeeBps]),
    send(a.factory, marketFactoryAbi, "setListingBounty", [BigInt(listing)]),
    setDelay(a, m.timelock.launchDelaySeconds),
  ];
}

const BATCH = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
  { type: "bytes" },
] as const;
const TWO_WORDS = [{ type: "bytes32" }, { type: "bytes32" }] as const;
/** What the timelock takes and names: the calls, no predecessor, and a salt that ties them to this manifest. */
export function proposal(calls: readonly Transaction[], name: string, manifestHash: Hex) {
  const salt = keccak256(stringToHex(`closari:${name}:${manifestHash}`));
  const executionData = encodeAbiParameters(BATCH, [
    calls.map((c) => ({ ...c, value: 0n })),
    encodeAbiParameters(TWO_WORDS, [zeroHash, salt]),
  ]);
  const id = keccak256(encodeAbiParameters(TWO_WORDS, [MODE, keccak256(executionData)]));
  return { executionData, id };
}

// --------------------------------------------------------------------------------------------------- the pool's money

/** The opening deposit that is only a test, and the part of it that comes back (M9 H12). */
export const TEST_DEPOSIT = 10_000_000n;
export const TEST_SHARES = 5_000_000n;
/** HousePool.DEAD_SHARES: the opening deposit gives so many shares to nobody. */
const DEAD_SHARES = 1_000n;
/** HousePool.MIN_SHARES_TO_BOOK. With fewer shares the dead ones would own a real part of what is booked. */
export const MIN_SHARES = 1_000_000n;
const almost = (x: bigint) => (x * 99n) / 100n;

/** `deposit`, and the least number of shares it must give: 1% under today's price, or exact for the opening one. */
function deposit(a: Addresses, depositor: Address, amount: bigint, { pool }: ChainState) {
  if (pool.supply > 0n && pool.navDeposit === 0n)
    throw new Error("the pool has shares and no value: it takes no deposit");
  const least =
    pool.supply === 0n ? amount - DEAD_SHARES : almost((amount * pool.supply) / pool.navDeposit);
  return [
    send(PINNED.usdg.address, iUSDGAbi, "approve", [a.pool, amount]),
    send(a.pool, housePoolAbi, "deposit", [amount, depositor, least]),
  ];
}

const usdg = (x: bigint) => {
  const rest = x % 1_000_000n;
  const whole = (x / 1_000_000n).toLocaleString("en-US");
  return `${whole}${rest ? `.${String(rest).padStart(6, "0").replace(/0+$/, "")}` : ""} USDG`;
};

function poolBatch(
  kind: Kind,
  m: CompleteManifest,
  a: Addresses,
  chain: ChainState,
): Pick<Batch, "from" | "transactions" | "words"> | null {
  const depositor = depositorOf(m);
  const role = Object.entries(m.multisigs).find(([, s]) =>
    isAddressEqual(s.address, depositor),
  )?.[0];
  if (!role) throw new Error("the pool's depositor is none of the manifest's multisigs");
  const from = { role, address: depositor };
  const { pool } = chain;
  const into = (amount: bigint) => ({
    from,
    transactions: deposit(a, depositor, amount, chain),
    words: [`${usdg(amount)} go into the pool. The shares go to the depositor, ${depositor}.`],
  });
  switch (kind.name) {
    case "test-deposit":
      return into(TEST_DEPOSIT);
    case "test-withdrawal": {
      if (pool.supply === 0n) throw new Error("the pool has no test deposit yet");
      if (pool.supply - TEST_SHARES < MIN_SHARES)
        throw new Error(
          `the withdrawal would leave fewer than ${MIN_SHARES} shares, about 1 USDG, in the pool. The 1,000 shares that ` +
            "belong to nobody would then take a real part of what comes in later. To leave completely, use the queue " +
            "(HousePool.requestWithdraw)",
        );
      const least = almost((TEST_SHARES * pool.navInstant) / pool.supply);
      return {
        from,
        transactions: [
          send(a.pool, housePoolAbi, "withdrawInstant", [TEST_SHARES, depositor, least]),
        ],
        words: [
          `About ${usdg(TEST_SHARES)} leave the pool, less the exit fee. They go to the depositor, ${depositor}.`,
        ],
      };
    }
    case "fund": {
      const rest = BigInt(m.pool.openingAmount) - pool.freeCash;
      if (rest <= 0n)
        throw new Error(
          `the pool has ${usdg(pool.freeCash)} already: use --top-up for more than the opening amount`,
        );
      return into(rest);
    }
    case "top-up":
      return into(kind.amount);
    case "book": {
      if (pool.unbooked <= 0n)
        throw new Error("the pool has nothing to book: all its USDG is counted");
      if (pool.supply < MIN_SHARES)
        throw new Error(
          `the pool has fewer than ${MIN_SHARES} shares, and nobody's shares would take a part of the money for good. ` +
            "Make a normal deposit, then book",
        );
      return {
        from,
        transactions: [send(a.pool, housePoolAbi, "bookTransfer", [])],
        words: [
          `${usdg(pool.unbooked)} that reached the pool by a plain transfer count as its cash. No shares are made for it.`,
        ],
      };
    }
    case "bounties": {
      const amount = BigInt(m.pool.bountyFund);
      return {
        from: { role: "treasury", address: m.multisigs.treasury.address },
        transactions: [
          send(PINNED.usdg.address, iUSDGAbi, "approve", [a.router, amount]),
          send(a.router, feeRouterAbi, "fundBounty", [amount]),
        ],
        words: [`${usdg(amount)} go into the fund that pays the bounties.`],
      };
    }
    default:
      return null;
  }
}

// ----------------------------------------------------------------------------------------------------------- a batch

/** One multisig's transaction, and what anybody can send once `wait` seconds have passed. */
export type Batch = {
  name: string;
  from: { role: string; address: Address };
  transactions: Transaction[];
  wait: bigint;
  later: Transaction[];
  /** The proposal in the timelock, if there is one. */
  id: Hex | null;
  /** What it does, one sentence a call, in the words of the alert that a proposal raises. */
  words: string[];
};

export function buildBatch(
  kind: Kind,
  m: CompleteManifest,
  a: Addresses,
  manifestHash: Hex,
  chain: ChainState,
): Batch {
  const direct = { name: kind.name, wait: 0n, later: [], id: null };
  const money = poolBatch(kind, m, a, chain);
  if (money) return { ...direct, ...money };
  if (kind.name === "void") {
    const args = [reasonHash(kind.reason)] as const;
    return {
      ...direct,
      from: { role: "guardian", address: m.multisigs.guardian.address },
      transactions: kind.markets.map((market) =>
        send(a.factory, marketFactoryAbi, "guardianVoid", [market, ...args]),
      ),
      words: kind.markets.map(
        (market) =>
          `Market ${market} becomes void: every share is paid at its average price, and the fees come back.`,
      ),
    };
  }
  if (kind.name === "pause" || kind.name === "resume") {
    const pause = kind.name === "pause";
    return {
      ...direct,
      from: { role: "guardian", address: m.multisigs.guardian.address },
      transactions: [send(a.factory, marketFactoryAbi, "setListingPaused", [pause])],
      words: [
        pause
          ? "No new markets are listed. Open ones trade, settle and pay as before."
          : "New markets can be listed again, by anyone.",
      ],
    };
  }

  const calls = timelockCalls(kind.name, m, a, chain.stakingIsLive);
  if (calls.length === 0) throw new Error("nothing changes: there is no batch to make");
  const { executionData, id } = proposal(calls, kind.name, manifestHash);
  const abi = timelock.timelockAbi;
  const propose = send(a.timelock, abi, "propose", [MODE, executionData, chain.delay]);
  const execute = send(a.timelock, abi, "execute", [MODE, executionData]);
  const stocks = Object.entries(m.assets).map(
    ([ticker, { token, clFeed }]) => [token, { ticker, feed: clFeed }] as const,
  );
  const known = { ...a, assets: new Map(stocks) };
  // Without a delay both go into one transaction of the multisig: if a call fails, nothing is left behind, not even the
  // proposal, which anybody could execute at any later time.
  const now = kind.name === "setup";
  return {
    name: kind.name,
    from: { role: "owner", address: m.multisigs.owner.address },
    transactions: now ? [propose, execute] : [propose],
    wait: chain.delay,
    later: now ? [] : [execute],
    id,
    words: calls.map((c) => timelock.inWords({ ...c, value: 0n }, known)),
  };
}

// ------------------------------------------------------------------------------------------ Safe's Transaction Builder

type Json = string | number | null | Json[] | { [key: string]: Json };
/** How the builder writes a file down for its checksum (`serializeJSONObject` in its src/lib/checksum.ts). */
function serialized(json: Json): string {
  if (Array.isArray(json)) return `[${json.map(serialized).join(",")}]`;
  if (typeof json !== "object" || json === null) return JSON.stringify(json);
  const keys = Object.keys(json).sort();
  return `{${JSON.stringify(keys)}${keys.map((k) => `${serialized(json[k] as Json)},`).join("")}}`;
}

/** A file that the builder opens without a warning. */
export function builderFile(
  title: string,
  words: readonly string[],
  from: Address,
  transactions: readonly Transaction[],
  createdAt: number,
) {
  const meta = {
    name: `Closari ${title}`,
    description: words.join(" "),
    txBuilderVersion: "1.18.0",
    createdFromSafeAddress: getAddress(from),
    createdFromOwnerAddress: "",
  };
  const file = {
    version: "1.0",
    chainId: "4663",
    createdAt,
    meta,
    transactions: transactions.map(({ to, data }) => ({
      to: getAddress(to),
      value: "0",
      data,
      contractMethod: null,
      contractInputsValues: null,
    })),
  };
  const checksum = keccak256(stringToHex(serialized({ ...file, meta: { ...meta, name: null } })));
  return { ...file, meta: { ...meta, checksum } };
}

// ------------------------------------------------------------------------------------------------------ command line

export const BATCH_USAGE = `usage: bun run launch:batch <what> [--manifest <path>]
  owner      --setup              every setting of the manifest and the launch delay, proposed and executed at once
             --budgets launch     the budgets after the launch day
             --final-delay        the timelock's final delay
             --only tiers         the staking tiers, once staking is live
  depositor  --test-deposit       10 USDG into the pool: the opening one, to see that shares arrive
             --test-withdrawal    half of it back
             --fund               the rest of the opening amount
             --top-up <USDG>      more money for the pool, in whole USDG
             --book               count USDG that was sent to the pool with a plain transfer
  treasury   --bounties           the fund that pays for listing and settling
  guardian   --pause, --resume    no new markets, or new markets again
             --void <market>[,<market>] --reason "<text>"
                                  end markets before their trading ends, with the reason that is published`;

/** Reads the command line; a text is what is wrong with it. */
export function parseBatchArgs(
  argv: readonly string[],
): { kind: Kind; manifest: string | undefined } | string {
  const kinds: Kind[] = [];
  let manifest: string | undefined;
  let reason: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const plain = PLAIN.find((name) => arg === `--${name}` && name !== "budgets");
    if (plain && plain !== "tiers") kinds.push({ name: plain });
    else if (arg === "--manifest") {
      manifest = argv[++i];
      if (!manifest) return "--manifest needs a path";
    } else if (arg === "--budgets") {
      const which = argv[++i];
      if (which !== "canary" && which !== "launch") return "--budgets takes canary or launch";
      kinds.push({ name: which === "canary" ? "setup" : "budgets" });
    } else if (arg === "--only") {
      if (argv[++i] !== "tiers") return "--only takes tiers";
      kinds.push({ name: "tiers" });
    } else if (arg === "--top-up") {
      const amount = argv[++i] ?? "";
      if (!/^[1-9][0-9]{0,6}$/.test(amount)) return "--top-up takes whole USDG, such as 1500";
      kinds.push({ name: "top-up", amount: parseUnits(amount, 6) });
    } else if (arg === "--void") {
      const markets = (argv[++i] ?? "").split(",");
      if (!markets.every((market) => isAddress(market)))
        return "--void takes the address of a market, or several with commas between them";
      const all = [...new Set(markets.map((market) => getAddress(market)))];
      kinds.push({ name: "void", markets: all, reason: "" });
    } else if (arg === "--reason") reason = argv[++i] ?? "";
    else return `unknown argument ${arg}`;
  }
  const [kind] = kinds;
  if (kind?.name === "void") {
    const problem = reasonProblem(reason ?? "");
    if (problem) return `${problem}. Give it with --reason "<text>"`;
    kind.reason = reason as string;
  } else if (reason !== undefined) return "--reason goes with --void";
  return kind && kinds.length === 1 ? { kind, manifest } : "say what the batch is for, one thing";
}
