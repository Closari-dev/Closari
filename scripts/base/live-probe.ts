// Runs the launch with this build's contracts on the real Base, without a key and without a transaction: one
// `eth_simulateV1` request, whose blocks the node throws away. Everything outside Closari is the chain's own: the B20 stock
// tokens and their factory, Coinbase's oracle registry, Chainlink's feeds, Permit2 and USDC. Stock forge cannot do this,
// because it does not know Base's B20 precompiles.
//
// One block holds the twelve steps of the deploy in their order, a view for every stock, the setup as one batch through the
// timelock, the opening deposit, one day for every stock and a share of each side of its market. A later block, after the
// bell, settles the day, pays the traders, takes the money back and empties the pool. Each transaction's gas is the node's.
//
// Usage: bun run scripts/base/live-probe.ts [contracts/launch/input.json]
// With the file that launch:input writes, the stocks, feeds, settings and pinned addresses are the manifest's; without it
// they are those of contracts/config and the launch settings below. BASE_RPC names another node.
//
// Not the chain's: the accounts, the USDC of the test account, and the day. The clock of the simulated blocks starts a
// minute after the newest round of the feeds, and the day is made up, so that this works at weekends too. The feeds write
// nothing in the simulation, so the day settles at the price it was listed at: with a strike at that price it ends as a tie.
// A second run with a strike 1.5% higher ends with a result.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { calendar as sessionsOf } from "@closari/core";
import {
  type Abi,
  type Address,
  concat,
  createPublicClient,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  getCreate2Address,
  type Hex,
  hexToBigInt,
  http,
  isAddressEqual,
  keccak256,
  pad,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import assets from "../../contracts/config/assets.8453.json";
import chain from "../../contracts/config/chain.8453.json";
import { type Artifact, readArtifact } from "../launch/hashes.ts";

/** The largest gas limit that Base takes for one transaction (EIP-7825). */
export const TX_GAS_MAX = 16_777_216n;
/** An account that nobody has. It plays every role. */
const RUNNER = getAddress("0x000000000000000000000000000000C105A21000");
/** The pool keeps 1,000 units of the opening deposit's shares for good. */
const DEAD = 1_000n;
const SHARE = 1_000_000n;
/** ISettlementOracle.VoidReason: TIE_ZONE and STALE. */
const VOIDS: Record<number, End> = { 3: "tie", 10: "stale" };
/** Constants.CL_STALE_MAX: a close from an older round is void. */
export const STALE_MAX = 87_300n;
const DAY = 86_400n;
type Day = { dayId: number; openTs: bigint; closeTs: bigint };
const MAX = 2n ** 256n - 1n;

export type Settings = {
  usdc: Address;
  permit2: Address;
  registry: Address;
  b20Factory: Address;
  stocks: {
    ticker: string;
    token: Address;
    clFeed: Address;
    tickPrice8: number;
    tieBandBps: number;
    volBps: number;
    budget: bigint;
  }[];
  sessions: Day[];
  strikeBps: number[];
  edgeBps: number[];
  baseFeeBps: number;
  rampMaxBps: number;
  closeBounty: bigint;
  batchBounty: bigint;
  listingBounty: bigint;
  limits: [number, number, number];
  launchDelay: bigint;
};

/** The launch settings with contracts/config, and the sessions of the next half-year: a manifest has two quarters. */
export function usualSettings(now = Date.now()): Settings {
  const iso = (days: number) => new Date(now + days * 86_400_000).toISOString().slice(0, 10);
  return {
    usdc: getAddress(chain.usdg.address),
    permit2: getAddress(chain.permit2.address),
    registry: getAddress(chain.oracleRegistry.address),
    b20Factory: getAddress(chain.b20Factory),
    // The stocks of the launch. The file has more: those that are prepared to join.
    stocks: assets.tickers.map((ticker) => {
      const pinned = (assets.assets as Record<string, { token: string; clFeed: string }>)[ticker];
      const volBps = (assets.volBps as Record<string, number>)[ticker];
      const tickPrice8 = (assets.tickPrice8 as Record<string, number>)[ticker];
      if (!pinned || !volBps || !tickPrice8)
        throw new Error(`assets.8453.json has not everything of ${ticker}`);
      return {
        ticker,
        token: getAddress(pinned.token),
        clFeed: getAddress(pinned.clFeed),
        ...{ tickPrice8, volBps, tieBandBps: assets.tieBandBps },
        budget: BigInt(assets.budget),
      };
    }),
    sessions: sessionsOf.sessionsBetween(iso(1), iso(183)).map((s) => ({
      ...{ dayId: s.dayId, openTs: BigInt(s.openTs), closeTs: BigInt(s.closeTs) },
    })),
    ...{ strikeBps: [0], edgeBps: [], baseFeeBps: 25, rampMaxBps: 250 },
    ...{ closeBounty: 20_000n, batchBounty: 10_000n, listingBounty: 10_000n },
    ...{ limits: [500, 2_000, 25], launchDelay: 3_600n },
  };
}

type Pin = { address: string };
type InputFile = {
  pinned: { usdg: Pin; permit2: Pin; oracleRegistry: Pin; b20Factory: string };
  timelock: { launchDelaySeconds: number };
  assets: {
    tickers: string[];
    tokens: string[];
    clFeeds: string[];
    tickPrice8: (number | string)[];
  };
  config: Record<"tieBandBps" | "volBps" | "strikeBps" | "edgeBps", number[]> &
    Record<"dayIds" | "openTs" | "closeTs", (number | string)[]> &
    Record<"baseFeeBps" | "rampMaxBps", number> &
    Record<"maxBudgetBps" | "maxReservedBps" | "exitFeeBps", number> &
    Record<"closeBounty" | "batchBounty" | "listingBounty", string | number> & {
      budgets: { canary: (string | number)[] };
    };
};
/** What the manifest says, by the file that the deploy scripts read too. */
export function settingsOf({ pinned, timelock, assets: a, config: c }: InputFile): Settings {
  const at = <T>(list: readonly T[], i: number, what: string): T => {
    const value = list[i];
    if (value === undefined) throw new Error(`input.json: ${what} has no entry ${i}`);
    return value;
  };
  return {
    usdc: getAddress(pinned.usdg.address),
    permit2: getAddress(pinned.permit2.address),
    registry: getAddress(pinned.oracleRegistry.address),
    b20Factory: getAddress(pinned.b20Factory),
    stocks: a.tickers.map((ticker, i) => ({
      ticker,
      token: getAddress(at(a.tokens, i, "assets.tokens")),
      clFeed: getAddress(at(a.clFeeds, i, "assets.clFeeds")),
      tickPrice8: Number(at(a.tickPrice8, i, "assets.tickPrice8")),
      tieBandBps: at(c.tieBandBps, i, "config.tieBandBps"),
      volBps: at(c.volBps, i, "config.volBps"),
      budget: BigInt(at(c.budgets.canary, i, "config.budgets.canary")),
    })),
    sessions: c.dayIds.map((day, i) => ({
      dayId: Number(day),
      openTs: BigInt(at(c.openTs, i, "config.openTs")),
      closeTs: BigInt(at(c.closeTs, i, "config.closeTs")),
    })),
    ...{ strikeBps: c.strikeBps, edgeBps: c.edgeBps },
    ...{ baseFeeBps: c.baseFeeBps, rampMaxBps: c.rampMaxBps },
    closeBounty: BigInt(c.closeBounty),
    batchBounty: BigInt(c.batchBounty),
    listingBounty: BigInt(c.listingBounty),
    limits: [c.maxBudgetBps, c.maxReservedBps, c.exitFeeBps],
    launchDelay: BigInt(timelock.launchDelaySeconds),
  };
}

const artifacts = new Map<string, Artifact>();
/** The folder of the build; `forge build`'s own when it is not named. */
let folder: string | undefined;
function artifact(name: string): Artifact {
  const known = artifacts.get(name) ?? readArtifact(name, folder);
  artifacts.set(name, known);
  return known;
}
const abiOf = (name: string): Abi => artifact(name).abi;

/** Creation code with the libraries' addresses filled in. */
function linked(name: string, libraries: Record<string, Address>): Hex {
  const { object, linkReferences } = artifact(name).bytecode;
  let code = object.replace(/^0x/, "");
  for (const file of Object.values(linkReferences))
    for (const [library, places] of Object.entries(file)) {
      const at = libraries[library];
      if (!at) throw new Error(`${name} needs the library ${library}`);
      for (const { start } of places)
        code = code.slice(0, start * 2) + at.slice(2).toLowerCase() + code.slice(start * 2 + 40);
    }
  return `0x${code}`;
}

/** The code hash of every view of a hub: the build's code with the hub's address in the place of its one immutable. */
export function viewCodeHash(hub: Address): Hex {
  const { object, immutableReferences } = artifact("StockView").deployedBytecode;
  let code = object.replace(/^0x/, "");
  const word = pad(hub).slice(2).toLowerCase();
  const kinds = Object.values(immutableReferences ?? {});
  if (kinds.length !== 1) throw new Error("StockView has other immutables than its hub");
  for (const { start, length } of kinds.flat())
    code = code.slice(0, start * 2) + word + code.slice((start + length) * 2);
  return keccak256(`0x${code}`);
}

/** ERC-7821 with a predecessor and a salt, as solady's Timelock reads it. */
const MODE: Hex = "0x0100000000007821000100000000000000000000000000000000000000000000";
type Call = { to: Address; data: Hex };
const batchOf = (calls: readonly Call[]): Hex =>
  encodeAbiParameters(
    [
      {
        type: "tuple[]",
        components: [
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
      { type: "bytes" },
    ],
    [
      calls.map(({ to, data }) => ({ to, value: 0n, data })),
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }],
        [pad("0x00"), keccak256(stringToHex("live-probe"))],
      ),
    ],
  );
const callOf = (to: Address, name: string, fn: string, args: unknown[]): Call => ({
  to,
  data: encodeFunctionData({ abi: abiOf(name), functionName: fn, args }),
});

type Step = {
  what: string;
  to?: Address;
  data: Hex;
  /** What is wrong with the answer, or null. */
  check?: ((ret: Hex) => string | null) | undefined;
  /** A question, not a transaction of the launch. */
  isRead?: boolean;
};
const word = (ret: Hex): bigint => (ret === "0x" ? -1n : hexToBigInt(ret.slice(0, 66) as Hex));
const is =
  (want: bigint | Address | boolean) =>
  (ret: Hex): string | null =>
    word(ret) === BigInt(want) ? null : `answers ${ret.slice(0, 66)}, not ${want}`;
/** The opening deposit: 100 USDC, or what the limits ask for when the budgets are larger. */
export function depositFor({ stocks, strikeBps, edgeBps, limits }: Settings): bigint {
  const markets = BigInt(marketsADay(strikeBps, edgeBps));
  const largest = stocks.reduce((m, { budget }) => (budget > m ? budget : m), 0n);
  const all = stocks.reduce((sum, { budget }) => sum + budget * markets, 0n);
  const least = [
    100_000_000n,
    (largest * 10_000n) / BigInt(limits[0]) + 1n,
    (all * 10_000n) / BigInt(limits[1]) + 1n,
  ];
  return least.reduce((m, x) => (x > m ? x : m));
}
/** One market for each strike, and one for all the edges together. */
const marketsADay = (strikes: readonly number[], edges: readonly number[]) =>
  strikes.length + (edges.length ? 1 : 0);
type End = "YES" | "NO" | "tie" | "stale";
/**
 * How the market of a strike ends when the price is where it was at the listing: YES above it, NO below, or a tie. `age` is
 * how old the feed's newest round is at the made-up bell. A quiet stock's can be too old for a price even with the short
 * session, and then the day has to be void for that.
 */
export function expectedEnd(strikeBps: number, tieBandBps: number, age = 0n): End {
  if (age > STALE_MAX) return "stale";
  if (Math.abs(strikeBps) <= tieBandBps) return "tie";
  return strikeBps < 0 ? "YES" : "NO";
}

/** The market factory's clones: LibClone.cloneDeterministic with keccak256(token, dayId, index) as the salt. */
function predictMarket(
  factory: Address,
  impl: Address,
  token: Address,
  dayId: number,
  index: number,
): Address {
  const types = [{ type: "address" }, { type: "uint32" }, { type: "uint256" }] as const;
  const salt = keccak256(encodeAbiParameters(types, [token, dayId, BigInt(index)]));
  const bytecode =
    `0x602c3d8160093d39f33d3d3d3d363d3d37363d73${impl.slice(2).toLowerCase()}5af43d3d93803e602a57fd5bf3` as Hex;
  return getCreate2Address({ from: factory, salt, bytecode });
}

/**
 * A session that a listing made at `now` can still open. The feeds write nothing in the simulation, so of the calendar's two
 * lengths it takes the usual one only if the feed that has been quiet for longest is still fresh enough at the close.
 */
export function madeUpDay(now: bigint, oldestRound: bigint): Day {
  const midnight = now - (now % DAY) + DAY;
  const days = [23_400n, 12_600n].map((length): Day => {
    const soon = now + 3_900n;
    const openTs = soon + length < midnight ? soon : midnight > soon ? midnight : soon;
    return { dayId: Number(openTs / DAY), openTs, closeTs: openTs + length };
  });
  const [usual, short] = days as [Day, Day];
  return usual.closeTs <= oldestRound + STALE_MAX ? usual : short;
}

export type Outcome = { step: Step; ok: boolean; gas: bigint; fault: string | null };
type SimulatedCall = {
  status: Hex;
  gasUsed: Hex;
  returnData: Hex;
  error?: { message?: string; data?: Hex };
};

export async function probe(
  settings: Settings,
  rpc = process.env.BASE_RPC ?? "https://mainnet.base.org",
  /** launch:deploy names the build that it is about to send. */
  out?: string,
) {
  if (out !== folder) artifacts.clear();
  folder = out;
  const client = createPublicClient({ transport: http(rpc, { timeout: 120_000 }) });
  const { usdc, registry, stocks } = settings;
  const rounds = await Promise.all(
    stocks.map(
      ({ clFeed }) =>
        client.readContract({
          address: clFeed,
          abi: abiOf("AggregatorV3Interface"),
          functionName: "latestRoundData",
        }) as Promise<readonly [bigint, bigint, bigint, bigint, bigint]>,
    ),
  );
  const newest = rounds.reduce((t, r) => (r[3] > t ? r[3] : t), 0n);
  // The simulated blocks follow the chain's state of a moment after that round. Five blocks a second.
  const latest = await client.getBlock();
  const parent = latest.number - (latest.timestamp - newest - 30n) * 5n;
  const { timestamp } = await client.getBlock({
    blockNumber: parent < latest.number ? parent : latest.number,
  });
  const now = timestamp + 30n;
  const oldest = rounds.reduce((t, r) => (r[3] < t ? r[3] : t), newest);
  const day = madeUpDay(now, oldest);

  const listing: Step[] = [];
  let into = listing;
  // Every transaction of the account counts, so the deploy's addresses are those of LaunchInput.predict.
  const at = (nonce: bigint) => getContractAddress({ from: RUNNER, nonce });
  const libraries = { PriorMath: at(0n), MarketSettlement: at(1n) };
  const [marketImpl, timelock, calendar, hub, allowList] = [at(2n), at(3n), at(5n), at(6n), at(7n)];
  const [pool, router, oracle, factory] = [at(8n), at(9n), at(10n), at(11n)];
  const create = (name: string, args: unknown[] = []) => {
    const bytecode = linked(name, libraries);
    const data = args.length ? encodeDeployData({ abi: abiOf(name), bytecode, args }) : bytecode;
    into.push({ what: `create ${name}`, data });
  };
  const send = (what: string, c: Call, check?: Step["check"]) => into.push({ what, ...c, check });
  const ask = (what: string, c: Call, check?: Step["check"]) =>
    into.push({ what, ...c, check, isRead: true });

  create("PriorMath");
  create("MarketSettlement");
  create("LMSRMarket", [usdc, settings.permit2]);
  create("Timelock");
  const roles = [RUNNER];
  send(
    "Timelock.initialize",
    callOf(timelock, "Timelock", "initialize", [0n, zeroAddress, roles, roles, roles]),
  );
  create("ExchangeCalendar", [timelock, factory]);
  create("StockViews", [settings.b20Factory, registry, timelock]);
  create("StockTokenAllowList", [hub, viewCodeHash(hub), timelock]);
  create("HousePool", [usdc, router, factory, timelock, RUNNER]);
  create("FeeRouter", [usdc, pool, factory, oracle, timelock, RUNNER]);
  create("SettlementOracle", [factory, router, timelock]);
  const links = { calendar, allowList, pool, oracle, router, marketImpl, timelock };
  create("MarketFactory", [{ ...links, staking: RUNNER, guardian: RUNNER }]);
  ask("the hub's own view code", callOf(hub, "StockViews", "VIEW_CODEHASH", []), (ret) =>
    ret === viewCodeHash(hub) ? null : "is not the build's",
  );

  // The factory has no code, so its answers are the only proof of it: yes for each stock, no for an ordinary contract and
  // for an address that only has the prefix of a B20 token.
  const isB20 = (token: Address): Call => ({
    to: settings.b20Factory,
    data: encodeFunctionData({
      abi: [
        {
          ...{ type: "function", name: "isB20Initialized", stateMutability: "view" },
          ...{ inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
        },
      ],
      args: [token],
    }),
  });
  for (const { ticker, token } of stocks)
    ask(`the B20 factory knows ${ticker}`, isB20(token), is(true));
  ask("and not USDC", isB20(usdc), is(false));
  const nobody = getAddress("0xb200000000000000000000000000000000001234");
  ask("and not an empty address", isB20(nobody), is(false));

  const count = Array.from(
    { length: marketsADay(settings.strikeBps, settings.edgeBps) },
    (_, k) => k,
  );
  const deposit = depositFor(settings);
  const funds = 10n * deposit;
  const listed = stocks.map((s) => {
    const args = encodeAbiParameters(
      [{ type: "address" }, { type: "address" }],
      [s.token, registry],
    );
    const bytecode = concat([linked("StockView", libraries), args]);
    const view = getCreate2Address({ from: hub, salt: pad("0x00"), bytecode });
    return {
      ...s,
      view,
      markets: count.map((k) => predictMarket(factory, marketImpl, view, day.dayId, k)),
    };
  });
  for (const { ticker, token, view } of listed) {
    send(`${ticker}: view`, callOf(hub, "StockViews", "create", [token]), is(view));
    ask(`${ticker}: viewOf`, callOf(hub, "StockViews", "viewOf", [token, registry]), is(view));
    ask(`${ticker}: token()`, callOf(view, "StockView", "token", []), is(token));
    ask(`${ticker}: registry()`, callOf(view, "StockView", "registry", []), is(registry));
    ask(`${ticker}: oraclePaused()`, callOf(view, "StockView", "oraclePaused", []), is(false));
    ask(
      `${ticker}: isGenuine`,
      callOf(allowList, "StockTokenAllowList", "isGenuine", [view]),
      is(true),
    );
  }

  // The setup batch, as the owner proposes it and anybody executes it. No Safe is between here.
  const sessions = [day, ...settings.sessions.filter(({ dayId }) => dayId > day.dayId)];
  const { strikeBps, edgeBps, baseFeeBps, rampMaxBps } = settings;
  const setup = batchOf([
    callOf(calendar, "ExchangeCalendar", "setSessions", [
      sessions.map(({ dayId }) => dayId),
      sessions.map(({ openTs, closeTs }) => ({ openTs, closeTs })),
    ]),
    ...listed.map(({ view, budget, clFeed, tickPrice8, tieBandBps, volBps }) =>
      callOf(allowList, "StockTokenAllowList", "setAsset", [
        view,
        {
          ...{ clFeed, tickPrice8, tieBandBps, volBps },
          ...{ budgetAbove: budget, budgetRange: budget, listed: true },
        },
      ]),
    ),
    callOf(factory, "MarketFactory", "setTemplate", [strikeBps, edgeBps]),
    callOf(factory, "MarketFactory", "setFees", [baseFeeBps, rampMaxBps]),
    callOf(oracle, "SettlementOracle", "setBounties", [settings.closeBounty, settings.batchBounty]),
    callOf(pool, "HousePool", "setLimits", settings.limits),
    callOf(factory, "MarketFactory", "setListingBounty", [settings.listingBounty]),
    callOf(timelock, "Timelock", "setMinDelay", [settings.launchDelay]),
  ]);
  const what = `setup, ${sessions.length} days`;
  send(`${what}: propose`, callOf(timelock, "Timelock", "propose", [MODE, setup, 0n]));
  send(`${what}: execute`, callOf(timelock, "Timelock", "execute", [MODE, setup]));

  const approve = (spender: Address): Call => ({
    to: usdc,
    data: concat(["0x095ea7b3", pad(spender), toHex(MAX, { size: 32 })]),
  });
  send("USDC: approve the pool", approve(pool), is(true));
  send(
    `deposit ${Number(deposit) / 1e6} USDC`,
    callOf(pool, "HousePool", "deposit", [deposit, RUNNER, 0n]),
  );
  for (const { ticker, view, markets } of listed) {
    const [market = zeroAddress] = markets;
    send(`${ticker}: listDay`, callOf(factory, "MarketFactory", "listDay", [view, day.dayId]));
    ask(`${ticker}: its market`, callOf(factory, "MarketFactory", "isMarket", [market]), is(true));
    send(`${ticker}: approve the market`, approve(market), is(true));
    for (const outcome of [1, 0])
      send(
        `${ticker}: buy a share of ${outcome ? "YES" : "NO"}`,
        callOf(market, "LMSRMarket", "buy", [outcome, SHARE, MAX, 2n ** 64n - 1n, zeroAddress]),
      );
  }

  // After the bell. The feeds have written nothing since the listing.
  const settling: Step[] = [];
  into = settling;
  listed.forEach(({ ticker, view, markets, tieBandBps }, i) => {
    const [market = zeroAddress] = markets;
    const args = [view, day.dayId];
    const roundId = rounds[i]?.[0] ?? 0n;
    send(
      `${ticker}: settleClose`,
      callOf(oracle, "SettlementOracle", "settleClose", [...args, roundId]),
    );
    send(
      `${ticker}: settleMarkets`,
      callOf(oracle, "SettlementOracle", "settleMarkets", [...args, 0n, 7n]),
    );
    const age = day.closeTs - (rounds[i]?.[3] ?? 0n);
    const end = expectedEnd(strikeBps[0] ?? 0, tieBandBps, age);
    ask(`${ticker}: ends as ${end}`, callOf(market, "LMSRMarket", "finalInfo", []), (ret) => {
      if (ret === "0x") return "there is no market";
      const [winner, reason] = decodeAbiParameters(
        [{ type: "uint8" }, { type: "uint8" }, { type: "uint256[]" }],
        ret,
      );
      const result = winner === 1 ? "YES" : "NO";
      const is = reason === 0 ? result : (VOIDS[reason] ?? "another void");
      return is === end ? null : `ends as ${is}, void reason ${reason}`;
    });
    // One share of each side is worth one USDC, whatever the result. A void rounds each side down.
    send(`${ticker}: claim`, callOf(market, "LMSRMarket", "claim", [RUNNER]));
    ask(
      `${ticker}: nothing is left to claim`,
      callOf(market, "LMSRMarket", "claimable", [RUNNER]),
      is(0n),
    );
    if (end === "YES" || end === "NO")
      send(`${ticker}: distribute the fees`, callOf(router, "FeeRouter", "distribute", [market]));
    markets.forEach((at, k) => {
      send(`${ticker}: sweep market ${k}`, callOf(at, "LMSRMarket", "sweep", []));
    });
  });
  ask("no budget is out", callOf(pool, "HousePool", "reserved", []), is(0n));
  send(
    "the depositor takes everything out",
    callOf(pool, "HousePool", "withdrawInstant", [deposit - DEAD, RUNNER, 0n]),
  );
  const balance = (who: Address) => callOf(usdc, "IUSDG", "balanceOf", [who]);
  let left = 0n;
  ask("USDC of the account in the end", balance(RUNNER), (ret) => {
    left = word(ret);
    return left > funds - funds / 100n && left <= funds ? null : `${left}`;
  });

  // USDC for the account: FiatToken keeps balances in the mapping of slot 9.
  const slot = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [RUNNER, 9n]),
  );
  const calls = (steps: readonly Step[]) =>
    steps.map(({ to, data }) => ({ from: RUNNER, ...(to ? { to } : {}), data }));
  const gasLimit = toHex(400_000_000n);
  const blockStateCalls = [
    {
      blockOverrides: { time: toHex(now), gasLimit },
      stateOverrides: { [usdc]: { stateDiff: { [slot]: toHex(funds, { size: 32 }) } } },
      calls: calls(listing),
    },
    { blockOverrides: { time: toHex(day.closeTs + 301n), gasLimit }, calls: calls(settling) },
  ];
  const blocks = (await client.request({
    method: "eth_simulateV1",
    params: [
      { blockStateCalls, validation: false },
      toHex(parent < latest.number ? parent : latest.number),
    ],
  } as never)) as { calls: SimulatedCall[] }[];
  const outcomes = [listing, settling].flatMap((steps, b) =>
    steps.map((step, i): Outcome => {
      const r = blocks[b]?.calls[i];
      const ok = r?.status === "0x1";
      const why = r ? `reverts ${r.error?.data ?? r.returnData} ${r.error?.message ?? ""}` : "";
      const fault = ok ? (step.check?.(r.returnData) ?? null) : why || "has no answer";
      return { step, ok, gas: BigInt(r?.gasUsed ?? 0), fault };
    }),
  );
  const same = listed.every(
    ({ view }, i) => !listed.slice(0, i).some((x) => isAddressEqual(x.view, view)),
  );
  if (!same) throw new Error("two stocks have one view");
  return { outcomes, day, now, left, funds, block: parent };
}

/** Prints what happened and gives the number of faults. */
function report({
  outcomes,
  day,
  now,
  left,
  funds,
  block,
}: Awaited<ReturnType<typeof probe>>): number {
  const time = (t: bigint) => `${new Date(Number(t) * 1_000).toISOString().slice(0, 16)} UTC`;
  console.log(
    `on the state of block ${block}: listed at ${time(now)}, open ${time(day.openTs)}, close ${time(day.closeTs)}`,
  );
  let bad = 0;
  for (const { step, gas, fault } of outcomes) {
    const tooMuch = gas > TX_GAS_MAX ? "MORE GAS THAN A TRANSACTION MAY USE" : null;
    const problem = fault ?? tooMuch;
    if (problem) bad += 1;
    const share = step.isRead
      ? ""
      : `${String(gas).padStart(9)} ${((Number(gas) / Number(TX_GAS_MAX)) * 100).toFixed(1).padStart(5)}%`;
    console.log(`${problem ? "BAD" : "ok "} ${step.what.padEnd(38)} ${share} ${problem ?? ""}`);
  }
  console.log(`the account had ${Number(funds) / 1e6} USDC and ends with ${Number(left) / 1e6}`);
  return bad;
}

if (import.meta.main) {
  const file = process.argv[2];
  const settings = file
    ? settingsOf(JSON.parse(readFileSync(resolve(file), "utf8")) as InputFile)
    : usualSettings();
  let bad = report(await probe(settings));
  console.log("\nthe same with one strike 1.5% above the price:");
  bad += report(await probe({ ...settings, strikeBps: [150], edgeBps: [] }));
  console.log(bad ? `${bad} faults` : "no fault");
  if (bad) process.exitCode = 1;
}
