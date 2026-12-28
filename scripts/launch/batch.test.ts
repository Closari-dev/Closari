// The multisigs' batches without a chain. scripts/test/e2e/setup.test.ts sends them through real Safes on a node.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  calendar,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iUSDGAbi,
  marketFactoryAbi,
  stockTokenAllowListAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type Address,
  decodeAbiParameters,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  parseAbiParameters,
  stringToHex,
  zeroAddress,
  zeroHash,
} from "viem";
import {
  type Batch,
  buildBatch,
  builderFile,
  type ChainState,
  callOf,
  checksumOf,
  fileText,
  HALT_REASON,
  type Kind,
  type KnownDay,
  MODE,
  parseBatchArgs,
  proposal,
  timelockCalls,
} from "./batch.ts";
import type { ChainConfig } from "./chain-config.ts";
import { capIn, capProblem, depositLines, stakesOf } from "./deposit-cap.ts";
import { misplacedFiles, TITLES, titleOf } from "./files.ts";
import { type CompleteManifest, launchInput, launchSessions, PINNED } from "./input.ts";
import { type Before, besidePrepared, closing, outOfOrder, phaseAfter } from "./make-batch.ts";
import type { LaunchManifest } from "./manifest.ts";
import { byViews } from "./open.ts";
import { bountyLevel, dayNeeds, poolAdvice, tradedMarkets } from "./pool-level.ts";
import {
  delayLine,
  noteProposal,
  parsePhase,
  readNoted,
  strangers,
  verdict,
} from "./post-config.ts";
import { predict, type Views } from "./predict.ts";
import { LOG_SPAN, type Operation, operations, stillPending, wasResumed } from "./proposals.ts";
import { fileOf, pinnedStocks, readBatchFile } from "./read.ts";
import { madeByHub, stocksIn } from "./stock-views.ts";
import {
  exampleJson,
  larger,
  completeJson as launchJson,
  syntheticManifest as launchManifest,
  type RawManifest,
  synthetic,
} from "./testing.ts";
import { makeTry, parseTry, tryCalls, trySteps } from "./try-safe.ts";
import {
  reasonHash,
  reasonProblem,
  type VoidMarket,
  voidEntry,
  voidedMarkets,
  voidProblem,
  voidSteps,
} from "./void.ts";
import type { Transaction } from "./words.ts";

/** Most cases use the larger plan, which has every kind of market; the launch's own plan has cases of its own. */
const completeJson = (): RawManifest => larger(launchJson());
const syntheticManifest = (change: (raw: RawManifest) => void = () => {}) =>
  launchManifest((raw) => {
    larger(raw);
    change(raw);
  });

const address = (byte: number) => synthetic(byte) as Address;
/** The stocks of the launch, as the example has them. The larger plan has three of its own. */
const LAUNCH = Object.keys(exampleJson().assets);
/** What the contracts call the token of each stock. */
const VIEWS = Object.fromEntries(
  [...new Set(["NVDA", "TSLA", "PLTR", ...LAUNCH])].map((ticker, i) => [
    ticker,
    getAddress(synthetic(0xe1 + i)),
  ]),
);
const listed = (of: LaunchManifest) => byViews(of as CompleteManifest, VIEWS);
/** As the team writes it, and as every command gets it: with the views in place of Coinbase's tokens. */
const own = syntheticManifest() as CompleteManifest;
const manifest = (change?: (raw: RawManifest) => void) => listed(syntheticManifest(change));
const m = manifest();
const { addresses: a } = predict(m.deployer, m.clsr.stakingDeployer);
const { owner, guardian, treasury } = m.multisigs;
/** What launch:read takes from the record of the deploy. */
const RECORD = {
  ...{ addresses: a, views: VIEWS },
  multisigs: { owner: owner.address, guardian: guardian.address, treasury: treasury.address },
};
const HASH = keccak256("0x01");
const EMPTY: ChainState["pool"] = {
  ...{ supply: 0n, navDeposit: 0n, navInstant: 0n, freeCash: 0n },
  ...{ reserved: 0n, unbooked: 0n, shares: 0n, queued: 0n, cap: 0n },
};
/** After the test deposit and the withdrawal of half of it. */
const TESTED: ChainState["pool"] = {
  ...EMPTY,
  ...{ supply: 5_000_000n, navDeposit: 5_012_500n, navInstant: 5_012_500n, freeCash: 5_012_500n },
  shares: 4_999_000n,
};

/** The chain as the setup leaves it. */
function configured(of = m, change: Partial<ChainConfig> = {}): ChainConfig {
  const sessions = new Map(
    launchSessions(of).map((s) => [
      s.dayId,
      { openTs: BigInt(s.openTs), closeTs: BigInt(s.closeTs) },
    ]),
  );
  const budget = BigInt(of.canary.budgetAbove);
  return {
    // Long before the calendar's earliest day: no day can be listed yet.
    ...{ sessions, time: 1_798_000_000n, paused: false, hasListed: false },
    ...{ locked: new Set(), leftOut: new Set() },
    assets: Object.entries(of.assets).map(([ticker, x]) => ({
      ...{ ticker, token: x.token },
      asset: {
        ...{ clFeed: x.clFeed, tickPrice8: Number(x.tickPrice8), tieBandBps: x.tieBandBps },
        ...{ volBps: x.volBps, budgetAbove: budget, budgetRange: budget, listed: true },
      },
    })),
    ...of.template,
    fees: [of.fees.launchPeriod.baseFeeBps, of.fees.rampMaxBps],
    bounties: [BigInt(of.bounties.close), BigInt(of.bounties.batch)],
    listingBounty: BigInt(of.bounties.listing),
    limits: [of.pool.limits.maxBudgetBps, of.pool.limits.maxReservedBps, of.pool.limits.exitFeeBps],
    tiers: null,
    ...change,
  };
}
const chain = (change: Partial<ChainState> = {}): ChainState => ({
  ...{ block: 1_000n, delay: 3_600n, stakingIsLive: false, bountyFund: 0n },
  ...{ pool: TESTED, config: configured() },
  ...change,
});
const make = (kind: Kind, state = chain(), of = m): Batch => buildBatch(kind, of, a, HASH, state);

const ABIS = [timelock.timelockAbi, stockTokenAllowListAbi, marketFactoryAbi] as Abi[];
/** Each call with its contract, function and arguments. */
const decoded = (calls: readonly Transaction[]) =>
  calls.map(({ to, data }) => {
    const own = [
      [PINNED.usdg.address, iUSDGAbi],
      [a.pool, housePoolAbi],
      [a.router, feeRouterAbi],
    ].find(([at]) => at === to)?.[1] as Abi | undefined;
    for (const abi of own ? [own] : ABIS)
      try {
        const { functionName, args = [] } = decodeFunctionData({ abi, data });
        return { to, functionName, args };
      } catch {}
    return { to, functionName: data.slice(0, 10), args: [] };
  });
const names = (calls: readonly Transaction[]) => decoded(calls).map((c) => c.functionName);
const launched = (raw: RawManifest) => {
  raw.clsr.token = synthetic(0x71);
  raw.clsr.holder = synthetic(0x72);
  raw.staking.tiers = ["1", "10", "100"].map((t) => `${t}${"0".repeat(21)}`);
};

describe("the setup batch", () => {
  const before = chain({ delay: 0n, pool: EMPTY, config: null });
  const setup = make({ name: "setup" }, before);

  test("is one transaction of the owner: propose without a delay, and execute", () => {
    expect(setup.from).toEqual({ role: "owner", address: owner.address });
    expect(names(setup.transactions)).toEqual(["propose", "execute"]);
    expect(setup.transactions.map(({ to }) => to)).toEqual([a.timelock, a.timelock]);
    expect(setup.later).toEqual([]);
    const [propose, execute] = decoded(setup.transactions).map(({ args }) => args);
    expect(propose?.[0]).toBe(MODE);
    expect(propose?.[2]).toBe(0n);
    expect(execute).toEqual(propose?.slice(0, 2) as never);
  });

  test("with every session an hour late no signer can read it as good (review of 2026-12-26)", () => {
    const [propose, execute] = setup.transactions as [Transaction, Transaction];
    const calls = timelock.callsOf(
      decodeFunctionData({ abi: timelock.timelockAbi, data: propose.data }).args?.[1] as Hex,
    ) as timelock.TimelockCall[];
    const [first, ...others] = calls as [timelock.TimelockCall, ...timelock.TimelockCall[]];
    const { args } = decodeFunctionData({ abi: exchangeCalendarAbi, data: first.data });
    const [days, sessions] = args as unknown as [number[], { openTs: bigint; closeTs: bigint }[]];
    const file = (shift: bigint, step: "setup" | "correct" = "setup", closed = false) => {
      const moved = sessions.map((s) =>
        closed
          ? { openTs: 0n, closeTs: 0n }
          : { openTs: s.openTs + shift, closeTs: s.closeTs + shift },
      );
      const data = encodeFunctionData({
        ...{ abi: exchangeCalendarAbi, functionName: "setSessions", args: [days, moved] },
      });
      const { executionData } = proposal([{ to: first.to, data }, ...others], "setup", HASH);
      const again = [
        { to: propose.to, name: "propose", args: [MODE, executionData, 0n] },
        { to: execute.to, name: "execute", args: [MODE, executionData] },
      ].map(({ to, name, args: own }) => ({
        ...{
          to,
          data: encodeFunctionData({
            abi: timelock.timelockAbi as Abi,
            functionName: name,
            args: own,
          }),
        },
      }));
      return fileText(fileOf(titleOf(step), owner.address, again, a, 0, VIEWS));
    };
    expect(readBatchFile(file(0n), RECORD).words.join()).toContain(
      "all as this checkout's calendar has them",
    );
    const refused = () => readBatchFile(file(3_600n), RECORD);
    expect(refused).toThrow(
      "the trading hours in this file are not those of this checkout's calendar: do not sign it",
    );
    // A correction may close days beyond the manifest's quarters, and says which. It never moves an hour, and a setup closes none.
    expect(readBatchFile(file(0n, "correct", true), RECORD).words.join()).toContain(
      "NOT AS THIS CHECKOUT'S CALENDAR HAS THEM: 2027-02-10: closed;",
    );
    expect(() => readBatchFile(file(3_600n, "correct"), RECORD)).toThrow("the trading hours");
    expect(() => readBatchFile(file(0n, "setup", true), RECORD)).toThrow("the trading hours");
    // Every day is named, once.
    let said = "";
    try {
      refused();
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said.split("\n")).toHaveLength(1 + days.length);
    expect(said).toContain(
      "2027-02-10: trading ends and the session opens at 10:30 ET, close at 17:00 ET",
    );
  });

  test("holds every setting in the order of the design, and the delay comes last", () => {
    const words = [
      new RegExp(`^1\\. Proposal ${setup.ids[0]}, which anybody can execute at once:$`),
      /Trading calendar: 34 days from 2027-02-10 to 2027-03-31, 0 of them closed, all as this checkout's calendar has them\.$/,
      /NVDA: price feed .* \(unchanged\), tie band 0\.5%, volatility 3%, .* 140 USDC \(above\) and 140 USDC \(range\), listed\.$/,
      /TSLA: .*volatility 3\.8%/,
      /PLTR: .*volatility 4\.1%/,
      /Markets of a day: strikes at -1\.5%, \+1\.5% and range edges at -1\.5%, \+1\.5%/,
      /Trading fee: 0\.25%, and up to 2\.5% more/,
      /Bounties: 2 USDC for settling a close, 1 USDC/,
      /Pool limits: at most 5% of the pool for one market and 50% for all open ones; exit fee 0\.25%\.$/,
      /Bounty for listing: 1 USDC\.$/,
      /The timelock's delay becomes 1 h\.$/,
      /IN ALL: 140 USDC for each market of NVDA, TSLA, PLTR\. A day has 9 markets and can cost the pool 1,260 USDC at most\.$/,
      new RegExp(`^2\\. Executes proposal ${setup.ids[0]}\\.$`),
    ];
    expect(setup.words).toHaveLength(words.length);
    for (const [i, word] of words.entries()) expect(setup.words[i]).toMatch(word);
  });

  test("keeps strikes and range edges apart", () => {
    const of = manifest((raw) => {
      raw.template = { strikeBps: [-200, 100], edgeBps: [-300, 300] };
    });
    const { words } = make({ name: "setup" }, before, of);
    expect(words[5]).toMatch(/strikes at -2%, \+1% and range edges at -3%, \+3%/);
  });

  test("sets the staking tiers only when staking is there to take them", () => {
    const state = { config: null, delay: 0n, pool: { cap: 0n } };
    const calls = (stakingIsLive: boolean, of = manifest(launched)) =>
      timelockCalls({ name: "setup" }, of, a, { stakingIsLive, ...state })[0] ?? [];
    expect(calls(true)).toHaveLength(11);
    expect(calls(false)).toHaveLength(10);
    expect(calls(true, m)).toHaveLength(10); // no tiers in the manifest yet
    expect(calls(true).at(-1)?.to).toBe(a.timelock);
    // A call to an address without code succeeds and does nothing.
    const tiers = (stakingIsLive: boolean, of = manifest(launched)) =>
      timelockCalls({ name: "tiers" }, of, a, { stakingIsLive, ...state });
    expect(() => tiers(false)).toThrow("staking is not live");
    expect(() => tiers(true, m)).toThrow("staking.tiers is null");
    expect(tiers(true)).toHaveLength(1);
  });

  test("covers the days from the setup to the end of the last quarter", () => {
    const at = (setupDate: string, quarters: string[]) => {
      const sessions = launchSessions(
        manifest((raw) => {
          raw.timelock.setupDate = setupDate;
          raw.calendar.quarters = quarters;
        }),
      );
      return [sessions.length, sessions[0]?.iso, sessions.at(-1)?.iso];
    };
    // The launch: four days of 2026, and 60 of the quarter after it.
    expect(at("2026-12-27", ["2026Q4", "2027Q1"])).toEqual([64, "2026-12-28", "2027-03-31"]);
    expect(at("2027-02-10", ["2027Q1", "2027Q2"])).toEqual([97, "2027-02-10", "2027-06-30"]);
    expect(at("2026-12-27", ["2027Q1"])).toEqual([60, "2027-01-04", "2027-03-31"]);
  });

  test("its values are those that the check compares with", () => {
    const { config } = launchInput(m, HASH);
    const sessions = launchSessions(m);
    expect(config.dayIds).toEqual(sessions.map((s) => s.dayId));
    expect(config.dayIds[0]).toBe(calendar.dayIdOf("2027-02-10"));
    expect(config.budgets).toEqual({
      canary: ["140000000", "140000000", "140000000"],
      launch: ["250000000", "250000000", "250000000"],
    });
    expect([config.baseFeeBps, config.rampMaxBps]).toEqual([25, 250]);
    expect(config.tiers).toEqual([]);
    expect(launchInput(manifest(launched), HASH).config.tiers).toHaveLength(3);
    // Tiers that wait in the manifest for a token are not on the chain yet.
    const early = manifest((raw) => {
      raw.staking.tiers = ["1", "2", "3"].map((t) => t + "0".repeat(21));
    });
    expect(launchInput(early, HASH).config.tiers).toEqual([]);
  });
});

describe("the owner's later batches", () => {
  const LAUNCH: Kind = { name: "budgets", budgets: "launch" };

  test("are proposed with the delay in force, and executed by anybody after it", () => {
    for (const [kind, delay] of [
      [LAUNCH, 3_600n],
      [{ name: "final-delay" }, 3_600n],
      [LAUNCH, 172_800n],
    ] as [Kind, bigint][]) {
      const batch = make(kind, chain({ delay }));
      expect(names(batch.transactions)).toEqual(["propose"]);
      expect(names(batch.later)).toEqual(["execute"]);
      expect(batch.wait).toBe(delay);
      const [{ args = [] } = {}] = decoded(batch.transactions);
      expect(args[2]).toBe(delay);
      // The id that the timelock gives the proposal, which the alert names.
      const [mode, executionData] = args as [Hex, Hex];
      expect(batch.ids).toEqual([keccak256(`${mode}${keccak256(executionData).slice(2)}` as Hex)]);
    }
    expect(make({ name: "final-delay" }).words).toEqual([
      expect.stringMatching(/^1\. Proposal 0x.*, which anybody can execute 1 h later:$/),
      "   - The timelock's delay becomes 48 h.",
    ]);
  });

  test("raise and lower the budgets of the stocks whose budget changes, and refuse when none does", () => {
    const { words, notes } = make(LAUNCH);
    expect(words).toHaveLength(5);
    expect(words[4]).toBe(
      "   - IN ALL: 250 USDC for each market of NVDA, TSLA, PLTR. A day of these stocks can cost the pool 750 USDC at most with one market a stock, and 2,250 USDC with three.",
    );
    expect(notes).toEqual([
      "CHECK THE AMOUNT: a day then has 9 markets and can cost the pool 2,250 USDC at most, 45% of the opening amount of 5,000 USDC.",
      expect.stringContaining("AFTER THIS THE POOL STAYS CLOSED TO OTHERS"),
    ]);
    expect(words[1]).toContain("NVDA");
    expect(words[1]).toContain("250 USDC (above) and 250 USDC (range)");
    expect(() => make({ name: "budgets", budgets: "canary" })).toThrow("nothing changes");
    const raised = configured();
    const assets = raised.assets.map((x) => ({
      ...x,
      asset: { ...x.asset, budgetAbove: 250_000_000n, budgetRange: 250_000_000n },
    }));
    const config = { ...raised, assets };
    expect(() => make(LAUNCH, chain({ config }))).toThrow("nothing changes");
    const back = make({ name: "budgets", budgets: "canary" }, chain({ config }));
    expect(back.words).toHaveLength(5);
    expect(back.words[3]).toContain("140 USDC (above) and 140 USDC (range)");
  });

  test("a proposal waits for no other one, and is never the same as an earlier one", () => {
    const { executionData } = proposal([], "budgets", HASH);
    const both = parseAbiParameters("(address,uint256,bytes)[], bytes");
    const [, opData] = decodeAbiParameters(both, executionData);
    const [predecessor, salt] = decodeAbiParameters(parseAbiParameters("bytes32, bytes32"), opData);
    expect(predecessor).toBe(zeroHash);
    expect(salt).not.toBe(zeroHash);
    const id = (kind: Kind, block = 1_000n, hash: Hex = HASH) =>
      buildBatch(kind, m, a, hash, chain({ block })).ids[0];
    expect(id(LAUNCH)).toBe(id(LAUNCH));
    // The timelock takes no proposal twice: up, down and up again has to work.
    expect(id(LAUNCH, 1_001n)).not.toBe(id(LAUNCH));
    expect(id(LAUNCH, 1_000n, zeroHash)).not.toBe(id(LAUNCH));
  });
});

describe("a correction", () => {
  const correct = (config: ChainConfig, of = m, stakingIsLive = false) =>
    make({ name: "correct", budgets: "canary" }, chain({ config, stakingIsLive }), of)
      .words.slice(1)
      .map((line) => line.replace("   - ", ""));

  test("changes what differs from the manifest, and nothing else", () => {
    expect(() => correct(configured())).toThrow("nothing changes");
    const cases: [Partial<ChainConfig>, RegExp][] = [
      [{ bounties: [3_000_000n, 1_000_000n] }, /^Bounties: 2 USDC for settling a close, 1 USDC/],
      [{ listingBounty: 0n }, /^Bounty for listing: 1 USDC/],
      [{ fees: [50, 250] }, /^Trading fee: 0\.25%/],
      [{ limits: [75, 5_000, 25] }, /^Pool limits: at most 5%/],
      [{ strikeBps: [-150] }, /^Markets of a day/],
      [{ strikeBps: [-150, 150, -150], edgeBps: [150] }, /^Markets of a day/],
    ];
    for (const [change, words] of cases) {
      const lines = correct(configured(m, change));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(words);
    }
  });

  test("puts one day of the calendar right, and closes a day that is too much", () => {
    const { sessions } = configured();
    const day = calendar.dayIdOf("2027-03-10");
    const early = { ...(sessions.get(day) as { openTs: bigint; closeTs: bigint }) };
    early.closeTs -= 10_800n;
    expect(correct(configured(m, { sessions: new Map([...sessions, [day, early]]) }))).toEqual([
      "Trading calendar: 1 days from 2027-03-10 to 2027-03-10, 0 of them closed, all as this checkout's calendar has them.",
    ]);
    const saturday = calendar.dayIdOf("2027-03-13");
    const extra = new Map([...sessions, [saturday, early]]);
    expect(correct(configured(m, { sessions: extra }))).toEqual([
      "Trading calendar: 1 days from 2027-03-13 to 2027-03-13, 1 of them closed, all as this checkout's calendar has them.",
    ]);
    // A day outside the manifest that is closed is as it should be.
    const closed = new Map([...sessions, [saturday, { openTs: 0n, closeTs: 0n }]]);
    expect(() => correct(configured(m, { sessions: closed }))).toThrow("nothing changes");
  });

  describe("of the calendar", () => {
    const HOUR = 3_600n;
    const [TUE, WED, THU] = ["2027-03-09", "2027-03-10", "2027-03-11"].map(calendar.dayIdOf) as [
      number,
      number,
      number,
    ];
    const { sessions } = configured();
    const timesOf = (day: number) => sessions.get(day) as { openTs: bigint; closeTs: bigint };
    /** The chain has an early close on these days, and it is `time` there. */
    const state = (days: number[], time: bigint, change: Partial<ChainConfig> = {}) => {
      const wrong = days.map((day) => {
        const { openTs, closeTs } = timesOf(day);
        return [day, { openTs, closeTs: closeTs - 3n * HOUR }] as const;
      });
      const all = new Map([...sessions, ...wrong]);
      return chain({ config: configured(m, { sessions: all, time, ...change }) });
    };
    const correctIt = (at: ChainState) => make({ name: "correct", budgets: "canary" }, at);
    const bell = timesOf(TUE).closeTs;

    test("has a proposal of its own, so that one that fails keeps nothing else back", () => {
      const batch = correctIt(state([THU], bell - 48n * HOUR, { fees: [50, 250] }));
      expect(names(batch.transactions)).toEqual(["propose", "propose"]);
      expect(names(batch.later)).toEqual(["execute", "execute"]);
      expect(new Set(batch.ids).size).toBe(2);
      expect(batch.words).toEqual([
        `1. Proposal ${batch.ids[0]}, which anybody can execute 1 h later:`,
        "   - Trading calendar: 1 days from 2027-03-11 to 2027-03-11, 0 of them closed, all as this checkout's calendar has them.",
        `2. Proposal ${batch.ids[1]}, which anybody can execute 1 h later:`,
        expect.stringMatching(/^ {3}- Trading fee: 0\.25%/),
      ]);
      // On Wednesday at 16:00 ET anybody can list Thursday.
      expect(batch.notes).toEqual([
        expect.stringContaining("has to be executed before 2027-03-10T21:00 UTC"),
      ]);
    });

    test("leaves out a day that anybody can list before the proposal runs, and names the guardian", () => {
      // Wednesday can be listed from Tuesday's bell on. The proposal needs an hour, the signers up to twelve.
      const near = state([WED, THU], bell - 13n * HOUR);
      const { words, notes } = correctIt(near);
      expect(words[1]).toContain("1 days from 2027-03-11 to 2027-03-11");
      expect(notes[0]).toStartWith(
        "LEFT OUT: 2027-03-10. Anybody can list it from 2027-03-09T21:00 UTC on",
      );
      expect(notes[0]).toContain("--skip all 2027-03-10, or --pause");
      expect(correctIt(state([WED], bell - 13n * HOUR - 1n)).words).toHaveLength(2);
      // With 48 hours in force two more days are near.
      const slow = { ...near, delay: 172_800n };
      expect(() => correctIt(slow)).toThrow(
        /nothing changes.*\nLEFT OUT: 2027-03-10.*\nLEFT OUT: 2027-03-11/,
      );
      expect(() => correctIt(state([WED], bell + HOUR))).toThrow("Anybody can list it now");
    });

    test("counts from the bell of the trading day before, also over a weekend, and names the earliest day", () => {
      const [FRI, MON, NEXT] = ["2027-03-05", "2027-03-08", "2027-03-09"].map(calendar.dayIdOf) as [
        number,
        number,
        number,
      ];
      const friday = timesOf(FRI).closeTs;
      for (const days of [
        [MON, NEXT],
        [NEXT, MON],
      ])
        expect(correctIt(state(days, friday - 24n * HOUR)).notes).toEqual([
          expect.stringContaining("before 2027-03-05T21:00 UTC"),
        ]);
      expect(() => correctIt(state([MON], friday - HOUR))).toThrow("from 2027-03-05T21:00 UTC on");
    });

    test("changes a near day once the guardian holds it back, or when nobody can list it any more", () => {
      const at = bell - HOUR;
      const paused = correctIt(state([WED], at, { paused: true }));
      expect(paused.words).toHaveLength(2);
      expect(paused.notes).toEqual([expect.stringContaining("Listing has to stay paused")]);
      const skipped = correctIt(state([WED], at, { leftOut: new Set([WED]) }));
      expect(skipped.notes).toEqual([
        expect.stringContaining("2027-03-10 has to stay left out until"),
      ]);
      const tooLate = timesOf(WED).openTs - HOUR;
      expect(() => correctIt(state([WED], tooLate - 1n))).toThrow("LEFT OUT");
      expect(correctIt(state([WED], tooLate)).notes).toEqual([]);
      // A day that the chain does not have at all cannot be listed.
      const missing = new Map([...sessions].filter(([day]) => day !== WED));
      const config = configured(m, { sessions: missing, time: at });
      expect(correctIt(chain({ config })).words).toHaveLength(2);
    });

    test("never touches a day that has markets", () => {
      const locked = { locked: new Set([WED]) };
      const only = state([WED], bell + HOUR, locked);
      expect(() => correctIt(only)).toThrow(/nothing changes.*\nCANNOT BE CHANGED: 2027-03-10/);
      const { words, notes } = correctIt(state([WED], bell + HOUR, { ...locked, fees: [50, 250] }));
      expect(words[1]).toContain("Trading fee");
      expect(words).toHaveLength(2);
      expect(notes).toEqual([expect.stringContaining("CANNOT BE CHANGED: 2027-03-10")]);
    });
  });

  test("puts one stock right, and takes one off the list that the manifest does not have", () => {
    const { assets } = configured();
    const [nvda, ...others] = assets as [(typeof assets)[number], ...typeof assets];
    const wrong = { ...nvda, asset: { ...nvda.asset, volBps: 999 } };
    const [line, ...more] = correct(configured(m, { assets: [wrong, ...others] }));
    expect(line).toMatch(/^NVDA: .*volatility 3%/);
    expect(more).toEqual([expect.stringMatching(/^IN ALL: 140 USDC for each market of NVDA\./)]);
    // One that somebody took off the list comes back.
    const unlistedNvda = { ...nvda, asset: { ...nvda.asset, listed: false } };
    expect(correct(configured(m, { assets: [unlistedNvda, ...others] }))[0]).toMatch(
      /^NVDA: .*, listed\.$/,
    );
    const extra = { ...nvda, ticker: "SPY", token: address(0x99) };
    const [off, ...rest] = correct(configured(m, { assets: [...assets, extra] }));
    expect(off).toMatch(/not listed any more\.$/);
    expect(rest).toEqual([]);
    const unlisted = { ...extra, asset: { ...extra.asset, listed: false } };
    expect(() => correct(configured(m, { assets: [...assets, unlisted] }))).toThrow("nothing");
  });

  test("sets the staking tiers once staking is live", () => {
    const of = manifest(launched);
    expect(correct(configured(of, { tiers: [1n, 2n, 3n] }), of, true)).toEqual([
      expect.stringContaining("Staking tiers"),
    ]);
    const right = of.staking.tiers?.map(BigInt) ?? [];
    expect(() => correct(configured(of, { tiers: right }), of, true)).toThrow("nothing changes");
  });
});

describe("the pool's money", () => {
  test("goes in by approve and deposit, and the shares go to the depositor", () => {
    const opening = make({ name: "test-deposit" }, chain({ pool: EMPTY }));
    expect(opening.from).toEqual({ role: "treasury", address: treasury.address });
    expect(decoded(opening.transactions)).toEqual([
      { to: PINNED.usdg.address, functionName: "approve", args: [a.pool, 10_000_000n] },
      // The opening deposit gives 1,000 shares to nobody; the rest must arrive to the unit.
      { to: a.pool, functionName: "deposit", args: [10_000_000n, treasury.address, 9_999_000n] },
    ]);
    expect(opening.words).toEqual([
      `1. The pool (${a.pool}) may take up to 10 USDC from this Safe.`,
      `2. 10 USDC go into the pool. At least 9.999 pool shares go to this Safe (${treasury.address}).`,
    ]);
  });

  test("the rest makes up the opening amount, and asks for 99.9% of today's shares", () => {
    const deposited = (kind: Kind, state = chain()) => decoded(make(kind, state).transactions)[1];
    const rest = 5_000_000_000n - TESTED.freeCash;
    const shares = (rest * TESTED.supply) / TESTED.navDeposit;
    const least = (shares * 999n + 999n) / 1_000n;
    expect(deposited({ name: "fund" })?.args).toEqual([rest, treasury.address, least]);
    const worth = { navInstant: 5_000_000_000n, navDeposit: 5_000_000_000n };
    const full = chain({ pool: { ...TESTED, ...worth } });
    expect(() => make({ name: "fund" }, full)).toThrow("use --top-up");
    // Once a day is listed, its budgets are not in the free cash and are not lost: nothing to fill up.
    const open = { ...TESTED, navInstant: 4_800_000_000n, reserved: 1_260_000_000n };
    expect(() => make({ name: "fund" }, chain({ pool: open }))).toThrow("the opening is over");
    expect(deposited({ name: "top-up", amount: 1_500_000_000n }, full)?.args[0]).toBe(
      1_500_000_000n,
    );
    const broken = chain({ pool: { ...TESTED, navDeposit: 0n } });
    expect(() => make({ name: "fund" }, broken)).toThrow("no value");
  });

  test("a deposit asks for the larger of two numbers, and is refused while trades push its price", () => {
    const top = (amount: bigint): Kind => ({ name: "top-up", amount });
    const at = (navInstant: bigint) =>
      chain({ pool: { ...TESTED, supply: 100_000_000n, navDeposit: 100_000_000n, navInstant } });
    const least = (amount: bigint, navInstant: bigint) =>
      decoded(make(top(amount), at(navInstant)).transactions)[1]?.args[2];
    // Equal prices: 99.9% of the 50 shares of now is more than what a cost of 1% leaves.
    expect(least(50_000_000n, 100_000_000n)).toBe(49_950_000n);
    // 1% apart, the last pool that takes one. A small deposit costs nearly the whole 1% there, and core's number is larger.
    const edge = least(1_000_000n, 99_000_000n) as bigint;
    expect(edge).toBeGreaterThan(999_000n);
    expect(edge).toBeLessThanOrEqual(1_000_000n);
    for (const kind of [top(50_000_000n), top(1_000_000n), { name: "fund" }] as Kind[])
      expect(() => make(kind, at(98_999_999n))).toThrow("more than 1% apart");
    expect(make(top(50_000_000n), at(100_000_000n)).notes[0]).toContain("IN ONE EVENING");
    expect(make({ name: "test-deposit" }, chain({ pool: EMPTY })).notes.join()).not.toContain(
      "EVENING",
    );
  });

  const TEN: ChainState["pool"] = {
    ...EMPTY,
    ...{ supply: 10_000_000n, navInstant: 10_025_000n, navDeposit: 10_025_000n },
    ...{ freeCash: 10_025_000n, shares: 9_999_000n },
  };

  test("a part of the test deposit comes back to the depositor, and its real value is said", () => {
    const back = make({ name: "test-withdrawal" }, chain({ pool: TEN }));
    // Half of 10.025 USDC, less 1%.
    expect(decoded(back.transactions)).toEqual([
      {
        ...{ to: a.pool, functionName: "withdrawInstant" },
        args: [5_000_000n, treasury.address, 4_962_375n],
      },
    ]);
    expect(back.notes[0]).toContain("5.0125 USDC");
    // After 5,000 USDC were booked, the same shares are worth much more.
    const rich = { ...TEN, navInstant: 5_010_000_000n, freeCash: 5_010_000_000n };
    const { notes } = make({ name: "test-withdrawal" }, chain({ pool: rich }));
    expect(notes[0]).toContain("2,505 USDC");
    expect(() => make({ name: "test-withdrawal" }, chain({ pool: EMPTY }))).toThrow(
      "no test deposit",
    );
  });

  test("an instant withdrawal leaves a million shares and takes only free cash", () => {
    const take = (shares: bigint, change: Partial<ChainState["pool"]> = {}) =>
      make({ name: "withdraw", shares }, chain({ pool: { ...TEN, ...change }, config: null }));
    const { from, transactions } = take(9_000_000n);
    expect(from.address).toBe(treasury.address);
    expect(decoded(transactions)[0]?.args.slice(0, 2)).toEqual([9_000_000n, treasury.address]);
    expect(() => take(9_000_001n)).toThrow(/fewer than 1000000 shares.*--withdraw all/);
    expect(() => take(4_000_000n, { shares: 3_000_000n })).toThrow("has 3 shares, not 4");
    expect(() => take(5_000_000n, { freeCash: 5_012_499n })).toThrow("only 5.012499 USDC are free");
    expect(() => take(5_000_000n, { freeCash: 5_012_500n })).not.toThrow();
    // Whoever is in the queue comes before.
    expect(() => take(5_000_000n, { queued: 5_012_501n })).toThrow("only 5.012499 USDC are free");
  });

  test("as much as the free cash pays goes out at once, and a million shares stay", () => {
    const now = (change: Partial<ChainState["pool"]> = {}) => {
      const pool = { ...TEN, ...change };
      const batch = make({ name: "withdraw", shares: "now" }, chain({ pool, config: null }));
      return decoded(batch.transactions)[0]?.args;
    };
    expect(now()?.slice(0, 2)).toEqual([9_000_000n, treasury.address]);
    expect(now({ shares: 4_000_000n })?.[0]).toBe(4_000_000n);
    // Half of the value is in open markets, or belongs to the queue.
    expect(now({ freeCash: 5_012_500n })?.[0]).toBe(5_000_000n);
    expect(now({ queued: 5_012_500n })?.[0]).toBe(5_000_000n);
    for (const nothing of [{ freeCash: 0n }, { queued: 10_025_000n }, { supply: 1_000_000n }])
      expect(() => now(nothing)).toThrow("nothing can be paid at once");
  });

  test("everything goes out through the queue, to the depositor", () => {
    const all = make({ name: "withdraw", shares: "all" }, chain({ pool: TEN, config: null }));
    expect(decoded(all.transactions)).toEqual([
      { to: a.pool, functionName: "requestWithdraw", args: [9_999_000n, treasury.address] },
    ]);
    expect(all.words[0]).toContain(
      `Their value will go to this Safe (${treasury.address}). This cannot be cancelled.`,
    );
    expect(all.notes[0]).toBe(
      "This is final: it cannot be taken back, and no new day is funded until it is paid.",
    );
    expect(all.notes.join(" ")).toContain("an instant exit pays only from free cash");
    const none = chain({ pool: { ...TEN, shares: 0n } });
    expect(() => make({ name: "withdraw", shares: "all" }, none)).toThrow("no shares");
  });

  test("USDG that was sent with a plain transfer is booked once there are shares to take it", () => {
    const at = (pool: Partial<ChainState["pool"]>) =>
      chain({ pool: { ...TESTED, unbooked: 5_000_000_000n, ...pool } });
    const { transactions, from, notes } = make({ name: "book" }, at({}));
    expect(decoded(transactions)).toEqual([{ to: a.pool, functionName: "bookTransfer", args: [] }]);
    expect(notes).toEqual(["5,000 USDC are booked."]);
    expect(from.address).toBe(treasury.address);
    expect(() => make({ name: "book" }, at({ supply: 1_000_000n }))).not.toThrow();
    for (const supply of [0n, 999_999n])
      expect(() => make({ name: "book" }, at({ supply }))).toThrow(
        "Make a normal deposit, then book",
      );
    expect(() => make({ name: "book" }, at({ unbooked: 0n }))).toThrow("nothing to book");
  });

  test("the bounty fund is filled up to the manifest's amount, never above", () => {
    const fill = (bountyFund: bigint, of = m) =>
      make({ name: "bounties" }, chain({ bountyFund }), of);
    const target = BigInt(m.pool.bountyFund);
    expect(decoded(fill(0n).transactions)).toEqual([
      { to: PINNED.usdg.address, functionName: "approve", args: [a.router, target] },
      { to: a.router, functionName: "fundBounty", args: [target] },
    ]);
    expect(decoded(fill(target - 1n).transactions)[1]?.args).toEqual([1n]);
    for (const full of [target, target + 1n])
      expect(() => fill(full)).toThrow("all that the manifest says");
  });

  test("another depositor than the treasury signs for the pool; the bounties stay the treasury's", () => {
    const other = manifest((raw) => {
      raw.pool.depositor = synthetic(0x21);
    });
    const fund = make({ name: "fund" }, chain(), other);
    expect(fund.from).toEqual({ role: "owner", address: address(0x21) });
    const bounties = make({ name: "bounties" }, chain(), other);
    expect(bounties.from).toEqual({ role: "treasury", address: treasury.address });
  });
});

describe("the launch's own plan: 100 USDC and one market a stock", () => {
  const small = listed(launchManifest());
  const state = (pool: Partial<ChainState["pool"]> = {}) =>
    chain({ config: configured(small), pool: { ...TESTED, ...pool } });

  test("the setup has one strike, no range and 2 USDC a market", () => {
    const { words } = make(
      { name: "setup" },
      chain({ delay: 0n, pool: EMPTY, config: null }),
      small,
    );
    const text = words.join("\n");
    expect(text).toMatch(/NVDA: .* 2 USDC \(above\) and 2 USDC \(range\), listed\./);
    expect(text).toContain("Markets of a day: one strike at the reference price, and no range.");
    expect(text).not.toContain("1.5%");
    expect(words.at(-2)).toBe(
      `   - IN ALL: 2 USDC for each market of ${LAUNCH.join(", ")}. A day has 6 markets and can cost the pool 12 USDC at most.`,
    );
    expect(text).toContain("Bounties: 0.02 USDC for settling a close, 0.01 USDC");
    expect(text).toContain("Bounty for listing: 0.01 USDC.");
  });

  test("the test deposit of 10 USDC is a part of the 100, and the rest makes it up", () => {
    expect(make({ name: "test-deposit" }, state(EMPTY), small).words[1]).toContain(
      "10 USDC go into",
    );
    const [, deposit] = decoded(make({ name: "fund" }, state(), small).transactions);
    expect(deposit?.args[0]).toBe(100_000_000n - TESTED.navInstant);
    const [, bounties] = decoded(make({ name: "bounties" }, state(), small).transactions);
    expect(bounties?.args).toEqual([5_000_000n]);
  });

  test("one traded market or several", () => {
    expect([1n, 3n].map(tradedMarkets)).toEqual([
      "the traded market goes",
      "all 3 traded markets go",
    ]);
  });

  test("two zeros too many or too few show in the words, in the note and to every signer", () => {
    const setup = (budget: string) => {
      const of = listed(
        launchManifest((raw) => {
          for (const x of [raw.canary, ...Object.values(raw.assets)] as RawManifest[])
            Object.assign(x, { budgetAbove: budget, budgetRange: budget });
        }),
      );
      return make({ name: "setup" }, chain({ delay: 0n, pool: EMPTY, config: null }), of);
    };
    const right = setup("2000000");
    expect(right.notes).toEqual([
      "CHECK THE AMOUNT: a day then has 6 markets and can cost the pool 12 USDC at most, 12% of the opening amount of 100 USDC.",
    ]);
    const many = setup("200000000");
    expect(many.notes[0]).toContain(
      "can cost the pool 1,200 USDC at most, 1200% of the opening amount",
    );
    expect(many.words.join()).toContain("IN ALL: 200 USDC for each market of");
    const file = builderFile("Closari setup", many.words, owner.address, many.transactions, 0);
    expect(readBatchFile(fileText(file), RECORD).words).toEqual(many.words);
  });

  test("equal budgets for both phases leave nothing to raise", () => {
    expect(() => make({ name: "budgets", budgets: "launch" }, state(), small)).toThrow(
      "nothing changes",
    );
    expect(() => make({ name: "correct", budgets: "launch" }, state(), small)).toThrow(
      "nothing changes",
    );
  });

  test("the marks are 72, 60 and 40 USDC, and the pool is filled up to 100", () => {
    const needs = dayNeeds(configured(small));
    // Six markets of 2 USDC under 20% are 60, and a day costs 12. One market under 5% needs 40.
    expect(needs).toEqual({ needed: 72_000_000n, least: 60_000_000n, forMarket: 40_000_000n });
    const says = (holds: bigint, change: Partial<Parameters<typeof poolAdvice>[0]> = {}) => {
      const level = { freeCash: holds, reserved: 0n, worst: holds, waits: false, queued: 0n };
      return poolAdvice({ ...level, paused: false, ...change }, needs, 100_000_000n);
    };
    expect(says(100_000_000n)).toBe(
      "nothing to do: the pool holds 100 USDC, and 72 USDC are enough",
    );
    expect(says(72_000_000n)).toStartWith("nothing to do");
    expect(says(71_990_000n)).toMatch(/^Top up 29 USDC: the pool holds 71\.99 USDC.*--top-up 29$/);
    // Under 60 some stocks can still be listed, and under 40 none.
    expect(says(59_990_000n)).toMatch(
      /^NOT EVERY STOCK CAN BE LISTED below 60 USDC\. Top up 41 USDC/,
    );
    expect(says(39_990_000n)).toMatch(/^NO DAY CAN BE LISTED below 40 USDC\. Top up 61 USDC/);
    // With a listed day the budgets count, and the amount is the same.
    const listed = { freeCash: 59_990_000n, reserved: 12_000_000n, worst: 59_990_000n };
    expect(says(71_990_000n, listed)).toBe(says(71_990_000n));
  });
});

test("the bounty fund says how long it lasts, with the date, and asks for more in time", () => {
  const config = configured(listed(launchManifest()));
  const now = Date.UTC(2026, 11, 29, 20) / 1_000; // the eve of the launch, before its bell
  const says = (fund: bigint, of = config, at = now) => bountyLevel(fund, of, at);
  // Six stocks at 0.04 USDC each. The eve counts, because its bell is still ahead.
  expect(says(5_000_000n)).toEqual({
    line: "5 USDC: a day of 6 stocks takes 0.24 USDC, so it lasts for 20 trading days, to 2027-01-27",
    warning: null,
  });
  expect(says(5_000_000n, config, now + 7_200).line).toEndWith("20 trading days, to 2027-01-28");
  expect(says(1_200_000n).warning).toBeNull();
  const few = says(1_190_000n);
  expect(few.line).toEndWith("to 2027-01-04. FILL IT UP: bun run launch:batch --bounties");
  expect(few.warning).toStartWith("the bounty fund has 1.19 USDC: ");
  expect(says(0n).line).toContain(
    "0 USDC: a day of 6 stocks takes 0.24 USDC, so less than one day",
  );
  // Without bounties nothing runs out.
  const none = { ...config, bounties: [0n, 0n] as const, listingBounty: 0n };
  expect(says(5_000_000n, none)).toEqual({ line: "5 USDC", warning: null });
});

/** What the steps before leave behind when everything went in its order. */
const BEFORE: Before = { paused: true, hasListed: false, notSkipped: [], opening: 100_000_000n };

describe("a stock with a former view, after Coinbase has moved to another registry", () => {
  const old = getAddress(address(0xd7));
  const former = { NVDA: [old] };
  const DAY = calendar.dayIdOf("2027-03-10");
  const skip = { name: "skip", ticker: "NVDA", day: "2027-03-10" } as const;
  const record = { ...RECORD, formerViews: former };

  test("is left out with both views, and the signers read which is which", () => {
    const state = chain({ formerViews: former });
    const batch = make({ ...skip, former: [[old, DAY]] }, state);
    expect(batch.words).toEqual([
      "1. NVDA is not listed for 2027-03-10.",
      "   NVDA (former view) is not listed for 2027-03-10.",
    ]);
    const { from, transactions, words } = batch;
    const file = builderFile("Closari skip", words, from.address, transactions, 0);
    expect(readBatchFile(fileText(file), record).words).toEqual(words);
    // A checkout without the newest record does not know it, and refuses the file.
    expect(() => readBatchFile(fileText(file), RECORD)).toThrow("does not write");
    const known = { ticker: "NVDA", day: "2027-03-10", reason: "dividend payment", source: "x" };
    const day = { ...known, lookedUp: "2026-12-26" } as never as KnownDay;
    const next = make({ name: "skip-next", days: [day, { ...day, token: old }] }, state);
    expect(next.words).toEqual(words);
    // The reason stands there once.
    expect(next.notes.filter((note) => note.startsWith("NVDA 2027-03-10"))).toHaveLength(1);
  });

  test("--new-views goes with a skip only", () => {
    const parsed = parseBatchArgs(["--skip", "NVDA", "2027-03-10", "--new-views"]);
    expect(parsed).toMatchObject({ kind: { name: "skip", newViews: true } });
    expect(parseBatchArgs(["--pause", "--new-views"])).toBe(
      "--new-views goes with --skip or --unskip",
    );
  });

  test("a void names the stock and the day of each market, and one that is not ours is a fault", async () => {
    const [one, two, other] = [0x91, 0x92, 0x93].map((x) => getAddress(address(x))) as [
      Address,
      Address,
      Address,
    ];
    const tokens = new Map([
      [one, VIEWS.NVDA],
      [two, old],
    ]);
    const client = {
      readContract: async (call: { address: Address; functionName: string; args?: Address[] }) =>
        call.functionName === "isMarket"
          ? tokens.has(call.args?.[0] as Address)
          : { token: tokens.get(call.address), dayId: DAY },
    } as never;
    const calls = (markets: Address[]) =>
      make({ name: "void", markets, reason: "A test." }).transactions;
    const asks = (markets: Address[], by = client) =>
      voidedMarkets(by, a, { stocks: m.assets, former }, calls(markets));
    expect(await asks([one, two])).toEqual({
      lines: [
        `market          ${one}: NVDA, trading day 2027-03-10, made by our factory: yes`,
        `market          ${two}: NVDA (former view), trading day 2027-03-10, made by our factory: yes`,
      ],
      ...{ faults: [], isChecked: true },
    });
    expect((await asks([one, other])).faults).toEqual([other]);
    const unread = await asks([one], null as never);
    expect(unread).toMatchObject({ faults: [], isChecked: false });
    expect(unread.lines[0]).toEndWith("made by our factory: NOT CHECKED");
    // A file that voids nothing needs no answer.
    const pause = make({ name: "pause" }).transactions;
    expect(await voidedMarkets(null, a, { stocks: m.assets }, pause)).toEqual({
      ...{ lines: [], faults: [], isChecked: true },
    });
  });
});

test("the full fee is a proposal of its own, and nothing is left to do once it is there", () => {
  const { from, words, transactions, later, notes, wait } = make({ name: "full-fee" });
  expect(from.role).toBe("owner");
  expect([names(transactions), names(later)]).toEqual([["propose"], ["execute"]]);
  expect(wait).toBe(3_600n);
  expect(words.slice(1)).toEqual(["   - Trading fee: 0.5%, and up to 2.5% more before the halt."]);
  expect(notes[0]).toContain("Open ones keep theirs");
  const full = chain({ config: configured(m, { fees: [50, 250] }) });
  expect(() => make({ name: "full-fee" }, full)).toThrow("nothing changes");
  expect(parseBatchArgs(["--full-fee"])).toMatchObject({ kind: { name: "full-fee" } });
  const file = builderFile("Closari full-fee", words, from.address, transactions, 0);
  expect(readBatchFile(fileText(file), RECORD).words).toEqual(words);
});

describe("what the steps before leave behind", () => {
  const fresh = { delay: 0n, pool: EMPTY };
  const setup = (change: Partial<Before>) =>
    outOfOrder({ name: "setup" }, fresh, [], { ...BEFORE, ...change });

  test("the setup waits until listing is paused and every known day is left out (review of 2026-12-26)", () => {
    expect(setup({})).toBeNull();
    expect(setup({ paused: false })).toStartWith(
      "listing is OPEN on the chain, and the guardian's batch",
    );
    const notSkipped = [
      { ticker: "NVDA", day: "2027-03-31" },
      { ticker: "GOOGL", day: "2027-03-15" },
    ];
    expect(setup({ notSkipped })).toStartWith(
      "not left out yet: NVDA 2027-03-31, GOOGL 2027-03-15. ",
    );
    for (const change of [{ paused: false }, { notSkipped }])
      expect(setup(change)).toEndWith("bun run launch:batch --guardian-start");
  });

  test("neither listing nor deposits open before the opening amount is in", () => {
    const worth = (team: bigint) => ({
      delay: 3_600n,
      pool: { ...EMPTY, supply: team, shares: team - 1_000n, navInstant: team, navDeposit: team },
    });
    const kinds: Kind[] = [{ name: "resume" }, { name: "deposit-cap", cap: 10_000_000_000n }];
    for (const kind of kinds) {
      const says = (team: bigint, change: Partial<Before> = {}) =>
        outOfOrder(kind, worth(team), [], { ...BEFORE, ...change });
      // After the test withdrawal the pool has 5 USDC.
      expect(says(5_012_500n)).toContain(
        "the opening amount of 100 USDC is not in the pool yet: --fund comes before",
      );
      expect(says(99_899_999n)).toContain("--fund");
      expect(says(99_900_000n)).toBeNull();
      // Weeks later a pool that has lost may open its deposits all the same.
      expect(says(80_000_000n, { hasListed: true })).toBeNull();
    }
    // Other people's money is not the team's.
    const others = { ...worth(5_000_000n).pool, supply: 200_000_000n, navInstant: 200_000_000n };
    expect(outOfOrder({ name: "resume" }, { delay: 3_600n, pool: others }, [], BEFORE)).toContain(
      "--fund",
    );
  });

  test("listing that is open before its step is never called right", () => {
    const listing = "LISTING IS OPEN, AND THAT IS RIGHT ONLY AFTER STEP 7 (--resume)";
    const lines = verdict(true, 1, 0, [], listing);
    expect(lines.at(-1)).toBe(listing);
    expect(lines.join()).not.toContain("everything is as the manifest says");
  });

  test("the guardian's --resume is found in the events, and a pause alone is none", async () => {
    const client = (paused: boolean[]) =>
      ({
        getLogs: async ({ fromBlock }: { fromBlock: bigint }) =>
          fromBlock === 1n ? paused.map((value) => ({ args: { paused: value } })) : [],
      }) as never;
    const asks = (paused: boolean[]) => wasResumed(client(paused), a.factory, 1n, 120_000n);
    expect(await asks([])).toBe(false);
    expect(await asks([true])).toBe(false);
    expect(await asks([true, false])).toBe(true);
  });
});

describe("deposits of everybody", () => {
  const small = listed(launchManifest());
  const CAP = 10_000_000_000n;
  /** 100 USDC of the team and 60 of others, at 1 USDC a share. */
  const SHARED: ChainState["pool"] = {
    ...{ supply: 160_000_000n, shares: 99_999_000n, navDeposit: 160_000_000n },
    ...{ navInstant: 160_000_000n, freeCash: 160_000_000n, reserved: 0n },
    ...{ unbooked: 0n, queued: 0n, cap: CAP },
  };
  const state = (pool: Partial<ChainState["pool"]> = {}, of = small) =>
    chain({ config: configured(of), pool: { ...SHARED, ...pool } });
  const ID = keccak256("0x77");
  const open: Kind = { name: "deposit-cap", cap: CAP };

  test("the setup says nothing of them, and the pool stays closed", () => {
    const { transactions, words } = make(
      { name: "setup" },
      chain({ delay: 0n, pool: EMPTY, config: null }),
      small,
    );
    expect(JSON.stringify(decoded(transactions), (_, v) => String(v))).not.toContain(
      "setDepositCap",
    );
    expect(words.join()).not.toMatch(/deposit/i);
  });

  test("are opened by the owner, through the timelock, as far as the manifest says", () => {
    const batch = make(open, state({ cap: 0n }), small);
    expect(batch.from.role).toBe("owner");
    expect(names(batch.transactions)).toEqual(["propose"]);
    expect(batch.words[1]).toBe(
      "   - Deposits by everybody are open while the pool is worth up to 10,000 USDC with them.",
    );
    expect(batch.notes[0]).toContain(
      "everybody can then deposit until the pool is worth 10,000 USDC",
    );
    expect(() => make(open, state(), small)).toThrow("nothing changes");
    expect(() =>
      make({ name: "deposit-cap", cap: 1_000_000_000n }, state({ cap: 0n }), small),
    ).toThrow("the manifest says 10,000 USDC");
    const closed = listed(launchManifest((raw) => (raw.pool.depositCap = "0")));
    expect(() => make(open, state({ cap: 0n }, closed), closed)).toThrow(
      "the manifest says 0 USDC",
    );
  });

  /** The setup of the chain after the opening, by either way. */
  const [HOUR, DAYS] = [3_600n, 172_800n];
  const phase = (kind: Kind, delay: bigint) =>
    phaseAfter(kind, { manifest: small }, { ...state(), delay }).LAUNCH_DELAY;

  test("with the option the same proposal sets the final delay, after the cap", () => {
    const both: Kind = { ...open, withFinalDelay: true };
    const batch = make(both, state({ cap: 0n }), small);
    expect(names(batch.transactions)).toEqual(["propose"]);
    expect([batch.ids.length, batch.later.length, batch.wait]).toEqual([1, 1, HOUR]);
    expect(batch.words.slice(1)).toEqual([
      "   - Deposits by everybody are open while the pool is worth up to 10,000 USDC with them.",
      "   - The timelock's delay becomes 48 h.",
    ]);
    expect(batch.notes.join("\n")).toMatch(
      /1 h after it is signed[\s\S]*SETTLE EVERY CORRECTION[\s\S]*48 h/,
    );
    // The guardian's closing finds the proposal by its cap, and cancels both parts with it.
    expect(capIn(decoded(batch.transactions)[0]?.args[1] as Hex, a.pool)).toBe(CAP);
    expect(phase(both, HOUR)).toBe("final");
    expect(phase({ name: "resume" }, DAYS)).toBe("final");
    // Once it is in force, an opening waits 48 hours and has nothing more to set.
    const again = make(both, { ...state({ cap: 0n }), delay: DAYS }, small);
    expect(again.words).toHaveLength(2);
    expect(again.notes.join("\n")).toContain("48 h after it is signed");
    expect(again.notes.join()).not.toContain("SETTLE");
    expect(() => make({ name: "final-delay" }, { ...state(), delay: DAYS }, small)).toThrow(
      "nothing changes",
    );
  });

  test("without the option the delay stays the one of the launch", () => {
    const batch = make(open, state({ cap: 0n }), small);
    expect(batch.words).toHaveLength(2);
    expect(batch.words.join()).not.toContain("delay");
    expect(batch.notes.join()).not.toContain("SETTLE");
    expect(phase(open, HOUR)).toBe("launch");
    expect(phase({ name: "resume" }, HOUR)).toBe("launch");
  });

  test("the checks say which delay is in force", () => {
    expect(delayLine(HOUR, small)).toBe(
      `delay           1 h, the one of the launch. 48 h have to follow by ${small.timelock.finalDelayBy} at the latest`,
    );
    expect(delayLine(DAYS, small)).toContain("48 h, the final one");
    expect(delayLine(7_200n, small)).toContain("AND THE MANIFEST HAS 1 h AND 48 h");
  });

  test("come after the treasury's test deposit and test withdrawal, and one after the other", () => {
    const says = (supply: bigint, pending: Hex[] = [], delay = 3_600n) =>
      outOfOrder(
        open,
        { delay, pool: { ...SHARED, supply } },
        pending.map((id) => ({ id })),
        BEFORE,
      );
    expect(says(0n)).toContain("no stranger is the first in the pool");
    expect(says(10_000_000n)).toContain("test withdrawal come before this");
    expect(says(5_001_000n)).toBeNull();
    expect(says(5_001_000n, [ID])).toContain("a proposal is pending");
    expect(says(5_001_000n, [], 0n)).toContain("the setup comes before this");
    // Listing waits for the proposal, and does not wait for open deposits.
    const resume = (pending: Hex[]) =>
      outOfOrder(
        { name: "resume" },
        { delay: 3_600n, pool: SHARED },
        pending.map((id) => ({ id })),
        BEFORE,
      );
    expect(resume([ID])).toContain("before listing goes on");
    expect(resume([])).toBeNull();
  });

  test("are closed by the guardian at once, with every waiting proposal that opens them again", () => {
    const batch = make({ name: "close-deposits", cancel: [ID] }, state(), small);
    expect(batch.from.role).toBe("guardian");
    expect(names(batch.transactions)).toEqual(["closeDeposits", "cancel"]);
    expect(batch.words).toEqual([
      "1. Nobody but the treasury can deposit in the pool any more, at once. Withdrawals go on as before.",
      `2. Proposal ${ID} is cancelled: nobody can execute it any more.`,
    ]);
    const { from: signer, transactions, words } = batch;
    const file = builderFile("Closari close-deposits", words, signer.address, transactions, 0);
    expect(readBatchFile(fileText(file), RECORD).words).toEqual(words);
    expect(
      outOfOrder(
        { name: "close-deposits", cancel: [] },
        { delay: 0n, pool: EMPTY },
        [{ id: ID }],
        BEFORE,
      ),
    ).toBeNull();
  });

  test("a prepared closing keeps no other file of the guardian waiting", () => {
    const [ready, ...more] = besidePrepared("close-deposits", "guardian", 7n);
    expect(ready).toContain("ONE signer signs it");
    expect(more).toEqual([]);
    for (const name of ["pause", "resume", "void", "skip", "cancel"] as const)
      expect(besidePrepared(name, "guardian", 7n)[0]).toContain("Set the nonce 7 in the app");
    expect(besidePrepared("fund", "treasury", 7n)).toEqual([]);
    expect(besidePrepared("cancel", "owner", 7n)).toEqual([]);
  });

  test("are not called closed while a proposal waits, or while nobody knows", () => {
    const NOW = 1_000_000n;
    const waits = (ready: bigint, cap = CAP) => [{ id: ID, cap, ready }];
    expect(closing(CAP, waits(NOW + 3_000n), NOW)).toEqual({ cancel: [ID], notes: [] });
    // It could be executed before the guardian's file is, and then a file with both calls would fail as a whole.
    for (const ready of [NOW - 1n, NOW + 1_800n]) {
      const { cancel, notes } = closing(CAP, waits(ready), NOW);
      expect(cancel).toEqual([]);
      expect(notes[0]).toMatch(/^NOT CLOSED FOR GOOD YET: .*--cancel 0x/);
    }
    expect(closing(CAP, null, NOW).notes[0]).toContain("THE RPC DID NOT SAY");
    expect(closing(CAP, [], NOW)).toEqual({ cancel: [], notes: [] });
    expect(closing(0n, waits(NOW + 3_000n), NOW).cancel).toEqual([ID]);
    for (const waiting of [[], waits(NOW, 0n)])
      expect(() => closing(0n, waiting, NOW)).toThrow("closed already");

    const lines = (cap: bigint, waiting: Parameters<typeof depositLines>[2]) =>
      depositLines({ ...SHARED, cap }, 69_000_000n, waiting).join("\n");
    expect(lines(0n, [])).toEndWith("deposits        are closed for everybody but the treasury");
    expect(lines(0n, waits(NOW))).toContain("THIS CAN CHANGE:");
    expect(lines(0n, waits(NOW))).toContain(`proposal ${ID} opens them up to 10,000 USDC`);
    expect(lines(0n, waits(NOW))).toContain("from 1970-01-12T13:46:40Z on");
    expect(lines(0n, null)).toContain("COULD NOT BE READ");
    expect(lines(CAP, [])).toEndWith("up to 10,000 USDC in all: there is room for 9,840 USDC");
    expect(lines(160_000_000n, [])).toEndWith("the pool is FULL");
  });

  test("a proposal that sets the cap is known by its calls", () => {
    const { ids, transactions } = make(open, state({ cap: 0n }), small);
    const [{ args = [] } = {}] = decoded(transactions);
    expect(ids).toHaveLength(1);
    expect(capIn(args[1] as Hex, a.pool)).toBe(CAP);
    expect(capIn(args[1] as Hex, a.router)).toBeNull();
    const other = make({ name: "final-delay" }, state(), small);
    expect(capIn(decoded(other.transactions)[0]?.args[1] as Hex, a.pool)).toBeNull();
    expect(capIn("0x", a.pool)).toBeNull();
  });

  test("the pool's lines say whose money it is, and what is left without the others", () => {
    const lines = depositLines(SHARED, 69_000_000n, []);
    expect(lines[0]).toBe(
      "whose money     100 USDC are the team's and 60 USDC belong to others, who can take them out at any time",
    );
    expect(lines.join()).not.toContain("NOTICE");
    const thin = { ...SHARED, shares: 39_999_000n };
    expect(depositLines(thin, 69_000_000n, [])[1]).toContain("have a top-up of 29 USDC ready");
    expect(depositLines({ ...SHARED, shares: 159_999_000n }, 69_000_000n, [])).toHaveLength(1);
    expect(stakesOf(EMPTY)).toEqual({ team: 0n, others: 0n });
  });

  test("more money in the pool changes no budget and no mark", () => {
    const rich = state({
      supply: 9_000_000_000n,
      navInstant: 9_000_000_000n,
      navDeposit: 9_000_000_000n,
      freeCash: 9_000_000_000n,
    });
    for (const kind of [
      { name: "budgets", budgets: "launch" },
      { name: "correct", budgets: "launch" },
    ] as Kind[])
      expect(() => make(kind, rich, small)).toThrow("nothing changes");
    expect(dayNeeds(configured(small))).toMatchObject({ needed: 72_000_000n, least: 60_000_000n });
  });

  test("larger budgets are not for a pool that everybody can enter", () => {
    const raise: Kind = { name: "budgets", budgets: "launch" };
    const notes = (kind: Kind, cap: bigint, config = configured()) =>
      make(kind, chain({ config, pool: { ...SHARED, cap } })).notes.join("\n");
    expect(notes(raise, CAP)).toContain("DO NOT SIGN THIS WHILE EVERYBODY CAN DEPOSIT");
    expect(notes({ name: "correct", budgets: "launch" }, CAP)).toContain("need a new contract");
    expect(notes(raise, 0n)).toContain("AFTER THIS THE POOL STAYS CLOSED TO OTHERS");
    const raised = configured();
    for (const x of raised.assets) x.asset.budgetAbove = x.asset.budgetRange = 200_000_000n;
    expect(notes({ name: "budgets", budgets: "canary" }, CAP, raised)).not.toContain(
      "new contract",
    );
  });

  test("the team's own steps count its own part only", () => {
    const early = {
      ...{ supply: 65_000_000n, shares: 4_999_000n },
      ...{ navInstant: 65_000_000n, navDeposit: 65_000_000n },
    };
    const [, deposit] = decoded(make({ name: "fund" }, state(early), small).transactions);
    expect(deposit?.args[0]).toBe(95_000_000n);
    expect(() => make({ name: "fund" }, state(), small)).toThrow(
      "the team's part of the pool is worth 100 USDC",
    );
    const all = make({ name: "withdraw", shares: "all" }, state(), small);
    expect(decoded(all.transactions)[0]?.args[0]).toBe(SHARED.shares);
    expect(all.notes.join("\n")).toContain("DEPOSITS ARE OPEN: --close-deposits first");
    expect(all.notes.join("\n")).toContain("OTHERS STAY BEHIND with 60 USDC");
    const alone = state({ supply: 100_000_000n, navInstant: 100_000_000n, cap: 0n });
    expect(make({ name: "withdraw", shares: "all" }, alone, small).notes.join()).not.toMatch(
      /OTHERS|OPEN/,
    );
    expect(() =>
      make({ name: "withdraw", shares: "all" }, state({ shares: 9_999_999n }), small),
    ).toThrow("less than 10 USDC");
  });

  test("USDG that came by a plain transfer is booked only when deposits are closed", () => {
    const sent = { unbooked: 32_000_000n };
    expect(() => make({ name: "book" }, state(sent), small)).toThrow("--close-deposits first");
    const booked = make({ name: "book" }, state({ ...sent, cap: 0n }), small);
    expect(booked.notes[1]).toMatch(/^12 USDC OF THEM GO TO OTHERS FOR GOOD, who hold 60 USDC/);
  });

  test("a correction sets a cap that differs, and leaves a closed pool closed", () => {
    const correct: Kind = { name: "correct", budgets: "canary" };
    const wrong = make(correct, state({ cap: 1_000_000_000n }), small);
    expect(wrong.words[1]).toContain("up to 10,000 USDC with them");
    expect(() => make(correct, state({ cap: 0n }), small)).toThrow(
      /nothing changes.*\nNOTICE: deposits are closed, and the manifest opens them up to 10,000 USDC: bun run launch:batch --deposit-cap 10000/,
    );
    const none = listed(launchManifest((raw) => (raw.pool.depositCap = "0")));
    expect(make(correct, state({}, none), none).words[1]).toContain(
      "Only the treasury can deposit.",
    );
    expect(() => make(correct, state({ cap: 0n }, none), none)).toThrow(/nothing changes[^\n]*$/);
    expect(capProblem(CAP, 0n)).toContain("the manifest says that it takes none");
    expect(capProblem(0n, CAP)).toBeNull();
  });
});

describe("does the pool need money", () => {
  const needs = dayNeeds(configured());
  const OPENING = 5_000_000_000n;
  const DAY = 1_260;
  const units = (x: number) => BigInt(Math.round(x * 1e6));
  /** A pool that holds so much: before the listing, or with a listed day whose trades count so much as lost at worst. */
  type State = { queued?: number; paused?: boolean };
  const says = (
    holds: number,
    day?: { atWorst: number; waits?: boolean } | null,
    { queued = 0, paused = false }: State = {},
  ) =>
    poolAdvice(
      {
        freeCash: units(day ? holds - DAY : holds),
        reserved: units(day ? DAY : 0),
        worst: units(holds - (day?.atWorst ?? 0)),
        waits: day?.waits ?? false,
        ...{ queued: units(queued), paused },
      },
      needs,
      OPENING,
    );

  test("goes by the settings of the chain", () => {
    expect(needs).toMatchObject({ needed: 4_060_000_000n, least: 2_800_000_000n });
    const none = configured().assets.map((x) => ({ ...x, asset: { ...x.asset, listed: false } }));
    expect(dayNeeds(configured(m, { assets: none })).needed).toBe(0n);
  });

  test("one line says it: nothing to do, or how much, up to the opening amount", () => {
    expect(says(5_000)).toBe("nothing to do: the pool holds 5,000 USDC, and 4,060 USDC are enough");
    expect(says(4_060)).toStartWith("nothing to do");
    expect(says(4_059)).toMatch(/^Top up 941 USDC: .*--top-up 941$/);
    expect(says(4_059.999999)).toStartWith("Top up 941 USDC");
    expect(says(2_800)).toStartWith("Top up 2,200 USDC");
    expect(says(2_799)).toMatch(/^NO DAY CAN BE LISTED below 2,800 USDC\. Top up 2,201 USDC/);
    // Larger budgets than the opening amount carries.
    const large = { needed: 7_250_000_000n, least: 1n, forMarket: 1n };
    const cash = { freeCash: 6_000_000_000n, reserved: 0n, worst: 6_000_000_000n };
    const level = { ...cash, waits: false, queued: 0n, paused: false };
    expect(poolAdvice(level, large, OPENING)).toStartWith("Top up 1,250 USDC");
  });

  test("the answer after the sweeps stays the same once the next day is listed, at any amount of trades", () => {
    for (const [holds, answer] of [
      [4_400, /^nothing to do: the pool holds 4,400 USDC/],
      [3_760, /^Top up 1,240 USDC: the pool holds 3,760 USDC.*--top-up 1240$/],
    ] as const) {
      expect(says(holds)).toMatch(answer);
      for (const atWorst of [0, 60, 351, DAY]) expect(says(holds, { atWorst })).toBe(says(holds));
    }
    // A day is listed: whatever is missing, "no day can be listed" would be wrong.
    expect(says(2_700, { atWorst: 0 })).toStartWith("Top up 2,300 USDC");
  });

  test("asks for no money while the team takes it out, or while listing is paused", () => {
    for (const day of [null, { atWorst: 60 }, { atWorst: 351, waits: true }])
      for (const holds of [5_000, 2_000])
        expect(says(holds, day, { queued: 1_500, paused: true })).toBe(
          "money is on its way out: 1,500 USDC of it wait in the queue, and no new day is funded until they are paid",
        );
    const paused = says(5.0125, null, { paused: true });
    // Somebody else's small request is no exit of the team: the pool goes on without that money.
    expect(says(5_000, null, { queued: 10 })).toBe(
      "nothing to do: the pool holds 4,990 USDC, without the 10 USDC that wait in the queue, and 4,060 USDC are enough",
    );
    expect(says(4_065, null, { queued: 10 })).toMatch(
      /^Top up 945 USDC: the pool holds 4,055 USDC, without the 10 USDC/,
    );
    expect(paused).toStartWith("listing is paused, so nothing is needed now.");
    expect(paused).toContain("has to hold 4,060 USDC, and it holds 5.0125 USDC");
    expect(says(5_000, null, { paused: true })).toStartWith("nothing to do");
  });

  test("while a day waits for its last sweep it names no amount", () => {
    const wait = "look again after tonight's last sweep: until then the pool takes no deposit.";
    for (const holds of [5_000, 4_060, 3_900])
      expect(says(holds, { atWorst: 351, waits: true })).toBe(wait);
    expect(says(4_060, { atWorst: DAY, waits: true })).toBe(wait);
    const short = says(4_059, { atWorst: DAY, waits: true });
    expect(short).toStartWith(wait);
    expect(short).toContain("Be ready to top up: if every open market goes against the pool");
    expect(short).toContain(
      "it holds 2,799 USDC, and not every stock can be listed below 2,800 USDC",
    );
    expect(short).not.toContain("--top-up");
  });
});

describe("the guardian's batches", () => {
  test("stop and resume listing", () => {
    for (const [name, paused] of [
      ["pause", true],
      ["resume", false],
    ] as const) {
      const batch = make({ name });
      expect(batch.from.address).toBe(guardian.address);
      expect(decoded(batch.transactions)).toEqual([
        { to: a.factory, functionName: "setListingPaused", args: [paused] },
      ]);
    }
  });

  test("cancel a proposal, and the owner can do it as well", () => {
    const id = keccak256("0x77");
    const by = (who: "guardian" | "owner") =>
      make({ name: "cancel", id, by: who }, chain({ config: null }));
    expect(decoded(by("guardian").transactions)).toEqual([
      { to: a.timelock, functionName: "cancel", args: [id] },
    ]);
    expect(by("guardian").from.address).toBe(guardian.address);
    expect(by("owner").from.address).toBe(owner.address);
    expect(by("owner").words).toEqual([
      `1. Proposal ${id} is cancelled: nobody can execute it any more.`,
    ]);
  });

  test("leave a day out, for one stock or for all", () => {
    const day = "2027-03-10";
    const skip = (name: "skip" | "unskip", ticker: string, on = day) =>
      make({ name, ticker, day: on }, chain({ config: null }));
    const one = skip("skip", "NVDA");
    const id = calendar.dayIdOf(day);
    expect(one.from.address).toBe(guardian.address);
    expect(decoded(one.transactions)).toEqual([
      {
        to: a.factory,
        functionName: "setSkip",
        args: [[getAddress(m.assets.NVDA?.token as Address)], [id], true],
      },
    ]);
    expect(one.words).toEqual(["1. NVDA is not listed for 2027-03-10."]);
    expect(skip("skip", "all").words).toEqual([
      "1. NVDA is not listed for 2027-03-10.",
      "   TSLA is not listed for 2027-03-10.",
      "   PLTR is not listed for 2027-03-10.",
    ]);
    expect(skip("unskip", "PLTR").words).toEqual(["1. PLTR can be listed again for 2027-03-10."]);
    // Until the bell of the trading day before, whatever lies between.
    const until = (on: string) => skip("skip", "NVDA", on).notes[0];
    expect(until(day)).toContain("before the bell on 2027-03-09, 16:00 ET (21:00 UTC)");
    expect(until("2026-12-28")).toContain("before the bell on 2026-12-24, 13:00 ET (18:00 UTC)");
    expect(skip("unskip", "NVDA").notes[0]).toContain("left out for a reason");
    expect(() => skip("skip", "SPY")).toThrow("not in the manifest");
    for (const no of ["2027-03-13", "2027-03-14", "2027-02-31"])
      expect(() => skip("skip", "NVDA", no)).toThrow("no trading day");
    // Good Friday: closed in this repository's calendar, perhaps not yet in the chain's.
    expect(skip("skip", "NVDA", "2027-03-26").words).toHaveLength(1);
  });

  test("leave out every day of a stock whose feed has died", () => {
    const skip = (day: string, to: string, ticker = "NVDA") =>
      make({ name: "skip", ticker, day, to }, chain({ config: null }));
    const batch = skip("2027-03-25", "2027-03-30");
    const days = ["2027-03-25", "2027-03-29", "2027-03-30"];
    const token = getAddress(m.assets.NVDA?.token as Address);
    expect(decoded(batch.transactions)[0]?.args).toEqual([
      ...[days.map(() => token), days.map(calendar.dayIdOf), true],
    ]);
    expect(batch.words).toEqual([`1. NVDA is not listed for ${days.join(", ")}.`]);
    expect(batch.notes[0]).toContain("before the bell on 2027-03-24");
    expect(skip("2027-03-25", "2027-03-30", "all").words).toHaveLength(3);
    expect(() => skip("2027-03-30", "2027-03-25")).toThrow("no trading day from");
    expect(() => skip("2027-01-01", "2027-12-31")).toThrow("at most 100");
  });
});

describe("the order of the steps", () => {
  const says = (kind: Kind, state: Partial<ChainState>, pending: Hex[] = []) =>
    outOfOrder(
      kind,
      chain(state),
      pending.map((id) => ({ id })),
      { ...BEFORE, hasListed: true },
    );
  const ID = keccak256("0x05");

  test("is held to", () => {
    const before = { delay: 0n, pool: EMPTY };
    expect(says({ name: "setup" }, before)).toBeNull();
    expect(says({ name: "setup" }, {})).toContain("--correct changes single settings");
    expect(says({ name: "setup" }, before, [ID])).toContain("cancel it before the setup");
    const correct = { name: "correct", budgets: "canary" } as const;
    const raise = { name: "budgets", budgets: "launch" } as const;
    const early: Kind[] = [
      ...(["final-delay", "fund", "test-deposit", "resume", "bounties"] as const).map((name) => ({
        name,
      })),
      ...[correct, raise],
    ];
    for (const kind of early) expect(says(kind, before)).toContain("the setup comes before");
    for (const kind of [correct, raise, { name: "final-delay" }, { name: "tiers" }] as Kind[]) {
      expect(says(kind, {})).toBeNull();
      expect(says(kind, {}, [ID])).toContain("a proposal is pending");
    }
    expect(says({ name: "resume" }, {})).toBeNull();
    expect(says({ name: "resume" }, {}, [ID])).toContain("before listing goes on");
    expect(says({ name: "test-deposit" }, { pool: EMPTY })).toBeNull();
    expect(says({ name: "test-deposit" }, {})).toContain("is done");
    expect(says({ name: "fund" }, { pool: EMPTY })).toContain("make the test deposit");
    expect(says({ name: "top-up", amount: 1n }, { pool: EMPTY })).toContain(
      "make the test deposit",
    );
    const untouched = { ...TESTED, supply: 10_000_000n };
    expect(says({ name: "fund" }, { pool: untouched })).toContain("a part of the test deposit");
    expect(says({ name: "fund" }, {})).toBeNull();
  });

  test("never stands in the way of an emergency", () => {
    const always: Kind[] = [
      { name: "pause" },
      { name: "void", markets: [], reason: "" },
      { name: "withdraw", shares: "all" },
      { name: "skip", ticker: "all", day: "2027-03-10" },
      { name: "cancel", id: ID, by: "guardian" },
    ];
    for (const kind of always) expect(says(kind, { delay: 0n, pool: EMPTY }, [ID])).toBeNull();
    expect(says({ name: "cancel", id: HASH, by: "owner" }, {}, [ID])).toContain("is pending");
  });
});

describe("a guardian void", () => {
  const [x, y] = [address(0x81), address(0x82)];
  const market = (change: Partial<VoidMarket> = {}): VoidMarket => ({
    ...{ address: x, ticker: "NVDA", dayId: calendar.dayIdOf("2026-12-28") },
    ...{ haltTs: 1_798_468_200n, isOpen: true }, // 2026-12-28, 14:30 UTC
    ...change,
  });
  const NOW = 1_798_459_200n; // 12:00 UTC
  const REASON = "NYSE announced at 6:40 ET that it stays closed today (weather).";

  test("is signed by the guardian, one call for each market, with the hash of the exact text", () => {
    const { from, transactions, words } = make({ name: "void", markets: [x, y], reason: REASON });
    expect(from.address).toBe(guardian.address);
    // `cast keccak "<the text>"`, which docs/guardian-voids.md tells readers to run.
    const hash = keccak256(new TextEncoder().encode(REASON));
    expect(decoded(transactions)).toEqual(
      [x, y].map((at) => ({ to: a.factory, functionName: "guardianVoid", args: [at, hash] })),
    );
    expect(words).toHaveLength(2);
    expect(words[1]).toContain(hash);
  });

  test("gives the entry for the public list, and the time that is left", () => {
    expect(voidEntry(market(), REASON, NOW)).toBe(
      `- **2026-12-28**: NVDA, trading day 2026-12-28, market \`${getAddress(x)}\`. ` +
        `Reason: "${REASON}" \`reasonHash\`: \`${reasonHash(REASON)}\``,
    );
    const early = market({ address: y, haltTs: 1_798_464_600n });
    const steps = voidSteps([market(), early], REASON, NOW);
    expect(steps.filter((line) => line.startsWith("- **"))).toHaveLength(2);
    // Whoever reads the entry before the void is executed can trade on it.
    const at = (start: string) => steps.findIndex((line) => line.startsWith(start));
    expect(steps[at("1. ")]).toContain(
      "Sign and execute without a pause, before 2026-12-28T13:30:00Z",
    );
    expect(at("TELL NOBODY")).toBeGreaterThan(0);
    expect(at("TELL NOBODY")).toBeLessThan(at("1. "));
    expect(at("2. Directly after it is executed, publish this")).toBeGreaterThan(at("1. "));
    expect(at("- **")).toBeGreaterThan(at("2. "));
  });

  test("is refused for another contract, after the end of trading, and twice", () => {
    expect(voidProblem(market(), x, NOW)).toBeNull();
    expect(voidProblem(market(), x, 1_798_468_199n)).toBeNull();
    expect(voidProblem(market(), x, 1_798_468_200n)).toContain("has ended");
    expect(voidProblem(null, x, NOW)).toContain("not a market of our factory");
    expect(voidProblem(market({ isOpen: false }), x, NOW)).toContain("void already");
  });

  test("needs a reason that a shell and Markdown leave as it is", () => {
    expect(reasonProblem(REASON)).toBeNull();
    for (const empty of ["", "  "]) expect(reasonProblem(empty)).toContain("is empty");
    for (const spaces of [" a", "a ", "a  b"]) expect(reasonProblem(spaces)).toContain("space");
    expect(reasonProblem("0xabcd")).toContain("hashed as bytes");
    for (const c of ['"', "`", "$", "\\", "!", "*", "_", "<", "|", "\n", "\t", "–", "é", "’"])
      expect(reasonProblem(`a${c}b`)).toContain("may not hold");
    expect(reasonProblem("a".repeat(500))).toBeNull();
    expect(reasonProblem("a".repeat(501))).toContain("longer");
  });
});

describe("the file for Safe's Transaction Builder", () => {
  const { transactions, words, from } = make({ name: "test-deposit" }, chain({ pool: EMPTY }));
  const file = builderFile(
    "Closari test-deposit",
    words,
    from.address,
    transactions,
    1_798_000_000_000,
  );
  /** A trip through JSON, which is how the app and launch:read see it. */
  const text = fileText(file);

  test("is for this chain and this Safe, and shows functions, names and amounts", () => {
    expect(file).toMatchObject({ version: "1.0", chainId: "8453" });
    expect(file.meta.createdFromSafeAddress).toBe(treasury.address);
    expect(file.transactions[1]).toMatchObject({
      ...{ to: a.pool, value: "0", data: null },
      contractMethod: { name: "deposit", payable: false },
      contractInputsValues: {
        ...{ assets: "10000000", receiver: treasury.address, minShares: "9999000" },
      },
    });
  });

  test("can be read when the manifest has its addresses in lower case", () => {
    const of = manifest((raw) => {
      raw.multisigs.treasury.address = raw.multisigs.treasury.address.toLowerCase();
    });
    const batch = make({ name: "test-deposit" }, chain({ pool: EMPTY }), of);
    const { from: signer, transactions: calls } = batch;
    const made = builderFile("Closari test-deposit", batch.words, signer.address, calls, 0);
    expect(readBatchFile(fileText(made), RECORD).words).toEqual(batch.words);
  });

  test("every kind of call comes out of the file as it went in", () => {
    const config = configured(m, { listingBounty: 0n });
    const market = address(0x81);
    const kinds: Kind[] = [
      ...(["fund", "bounties", "pause", "resume", "test-withdrawal", "final-delay"] as const).map(
        (name) => ({ name }),
      ),
      { name: "top-up", amount: 1_500_000_000n },
      { name: "withdraw", shares: "all" },
      { name: "cancel", id: HASH, by: "guardian" },
      { name: "skip", ticker: "all", day: "2027-03-10" },
      { name: "void", markets: [market], reason: "a" },
      { name: "correct", budgets: "canary" },
    ];
    const pool = {
      ...TESTED,
      ...{
        supply: 20_000_000n,
        freeCash: 20_000_000n,
        navInstant: 20_000_000n,
        shares: 19_999_000n,
      },
    };
    for (const kind of kinds) {
      const batch = make(kind, chain({ config, pool }));
      const made = builderFile("x", [], batch.from.address, batch.transactions, 0);
      const calls = (JSON.parse(JSON.stringify(made)) as typeof made).transactions.map(callOf);
      expect(calls).toEqual(batch.transactions.map(({ to, data }) => ({ to, data })));
    }
  });

  test("has the checksum that the builder works out", () => {
    // Its own way of writing the file down (safe-global/safe-wallet-monorepo, tx-builder, src/lib/checksum.ts).
    const write = (json: unknown): string => {
      if (Array.isArray(json)) return `[${json.map((el) => write(el)).join(",")}]`;
      if (typeof json === "object" && json !== null) {
        let acc = "";
        const keys = Object.keys(json).sort();
        acc += `{${JSON.stringify(keys)}`;
        for (const key of keys) acc += `${write((json as Record<string, unknown>)[key])},`;
        return `${acc}}`;
      }
      return `${JSON.stringify(json)}`;
    };
    const read = JSON.parse(text);
    delete read.meta.checksum;
    const own = write({ ...read, meta: { ...read.meta, name: null } });
    expect(keccak256(stringToHex(own))).toBe(file.meta.checksum);
  });

  test("is read by a signer in the words that were printed when it was written", () => {
    const read = readBatchFile(text, RECORD);
    expect(read.words).toEqual(words);
    expect(read).toMatchObject({ safe: treasury.address, role: "treasury", isRehearsal: false });
    for (const kind of [
      { name: "correct", budgets: "launch" },
      { name: "final-delay" },
    ] as Kind[]) {
      const batch = make(kind, chain({ config: configured(m, { fees: [1, 2] }) }));
      const { from: signer, transactions: calls } = batch;
      const made = builderFile(titleOf(kind.name), batch.words, signer.address, calls, 0);
      expect(readBatchFile(fileText(made), RECORD).words).toEqual(batch.words);
    }
    expect(Object.keys(pinnedStocks())).toContain("NVDA");
  });

  test("every step's file can be read by a signer, and its second step too", () => {
    const config = configured(m, { listingBounty: 0n, fees: [1, 2] });
    const pool = {
      ...TESTED,
      ...{
        supply: 20_000_000n,
        freeCash: 20_000_000n,
        navInstant: 20_000_000n,
        shares: 19_999_000n,
      },
    };
    const kinds: Kind[] = [
      ...(
        [
          ...["setup", "fund", "bounties", "pause", "resume", "test-deposit", "test-withdrawal"],
          ...["final-delay", "full-fee", "tiers", "registry", "book"],
        ] as ("fund" | "tiers")[]
      ).map((name) => ({ name })),
      { name: "budgets", budgets: "launch" },
      { name: "correct", budgets: "canary" },
      { name: "deposit-cap", cap: BigInt(m.pool.depositCap) },
      { name: "deposit-cap", cap: BigInt(m.pool.depositCap), withFinalDelay: true },
      { name: "close-deposits", cancel: [HASH] },
      { name: "top-up", amount: 1_500_000_000n },
      { name: "withdraw", shares: "all" },
      { name: "cancel", id: HASH, by: "guardian" },
      { name: "skip", ticker: "all", day: "2027-03-10" },
      { name: "void", markets: [address(0x81)], reason: "a" },
    ];
    const ANY = timelock.timelockAbi;
    let [read, second] = [0, 0];
    for (const kind of kinds) {
      const state = chain({
        ...{ config, stakingIsLive: true },
        pool: ["setup", "test-deposit"].includes(kind.name)
          ? EMPTY
          : { ...pool, unbooked: kind.name === "book" ? 5_000_000n : 0n },
      });
      const batch = make(kind, state, manifest(launched));
      const { from: signer, transactions: calls, words: said } = batch;
      const made = builderFile(titleOf(kind.name), said, signer.address, calls, 0);
      expect([kind.name, readBatchFile(fileText(made), RECORD).words]).toEqual([kind.name, said]);
      read++;
      for (const { to, data } of calls) {
        if (!isAddressEqual(to, a.timelock)) continue;
        const asked = decodeFunctionData({ abi: ANY, data });
        if (asked.functionName !== "propose") continue;
        const [mode, executionData] = asked.args;
        const args = [mode, executionData] as const;
        const execute = {
          to: a.timelock,
          data: encodeFunctionData({ abi: ANY, functionName: "execute", args }),
        };
        const title = titleOf(kind.name, { executes: true });
        if (!TITLES.live.has(title)) continue;
        const next = fileText(fileOf(title, signer.address, [execute], a, 0, RECORD.views));
        expect(readBatchFile(next, RECORD).words[0]).toStartWith("1. Executes proposal 0x");
        second++;
      }
    }
    expect(read).toBe(kinds.length);
    expect(second).toBeGreaterThan(6);
  });

  test("a rehearsal's file shows that the shares would go to somebody else", () => {
    const made = fileOf("REHEARSAL Closari fund", owner.address, transactions, a);
    const read = readBatchFile(fileText(made), RECORD);
    expect(read.isRehearsal).toBe(true);
    expect(read.words[1]).toContain(`go to ANOTHER ACCOUNT (${treasury.address})`);
  });

  test("is refused when it was changed, is for another chain or sends ETH", () => {
    expect(() => readBatchFile(text.replace("10000000", "90000000"), RECORD)).toThrow(
      "was changed",
    );
    expect(() => readBatchFile("{}", RECORD)).toThrow("no file of launch:batch");
    expect(() => readBatchFile("not JSON", RECORD)).toThrow("no file of launch:batch");
    const again = (change: (f: typeof file) => void) => {
      const copy = JSON.parse(text) as typeof file;
      change(copy);
      const { checksum: _, ...meta } = copy.meta;
      const body = { ...copy, meta: { ...meta, checksum: checksumOf(copy) } };
      return fileText(body);
    };
    const eth = again((f) => {
      (f.transactions[0] as { value: string }).value = "1";
    });
    expect(() => readBatchFile(eth, RECORD)).toThrow("sends ETH");
    const other = again((f) => {
      f.chainId = "1";
    });
    expect(() => readBatchFile(other, RECORD)).toThrow("for another chain than 8453");
  });

  test("a plain transfer stands out, and a call to an unknown contract is refused", () => {
    const send = (to: Address, data: Hex) =>
      readBatchFile(fileText(fileOf("Closari fund", treasury.address, [{ to, data }], a)), RECORD)
        .words[0];
    const amount = `${pad32(a.pool)}${5_000_000_000n.toString(16).padStart(64, "0")}`;
    expect(send(PINNED.usdg.address, `0xa9059cbb${amount}`)).toMatch(
      /^1\. A PLAIN TRANSFER of 5,000 USDC to the pool \(0x/,
    );
    // Pool shares have the same functions and the same six decimals as USDC, and are none.
    const shares = send(a.pool, `0xa9059cbb${pad32(address(0x66))}${amount.slice(64)}`);
    expect(shares).toStartWith("1. A PLAIN TRANSFER of 5,000 pool shares to ANOTHER ACCOUNT (0x");
    const allowed = send(a.pool, `0x095ea7b3${pad32(address(0x66))}${amount.slice(64)}`);
    expect(allowed).toEndWith("may take up to 5,000 pool shares from this Safe.");
    for (const words of [shares, allowed]) expect(words).not.toContain("USDC");
    expect(() => send(address(0x66), "0x12345678")).toThrow("does not know: do not sign it");
    // enableModule(address): a Safe that calls itself can give its control away.
    const module: Hex = `0x610b5925${pad32(address(0x66))}`;
    expect(() => send(treasury.address, module)).toThrow(`AN UNKNOWN CALL to ${treasury.address}`);
  });

  test("of a rehearsal is found in the folder of the real ones", async () => {
    const folder = mkdtempSync(join(tmpdir(), "closari-files-"));
    expect(misplacedFiles(join(folder, "none"))).toEqual([]);
    await Bun.write(join(folder, "input.json"), "{}");
    await Bun.write(join(folder, "fund.json"), text);
    expect(misplacedFiles(folder)).toEqual([]);
    const made = builderFile("REHEARSAL Closari fund", [], address(0x66), transactions, 0);
    await Bun.write(join(folder, "fund.json"), JSON.stringify(made));
    expect(misplacedFiles(folder)).toEqual(["fund.json"]);
  });
});

describe("a stock is known by its view", () => {
  const views = { NVDA: getAddress(synthetic(0xe1)), TSLA: getAddress(synthetic(0xe2)) };
  const byView = byViews(own, views);
  const [NVDA, TSLA] = [own.assets.NVDA?.token, own.assets.TSLA?.token] as [Address, Address];

  test("the calls have the view, and the signers read whose token stands behind it", () => {
    // PLTR has no view yet, so it is not there at all.
    expect(Object.keys(byView.assets)).toEqual(["NVDA", "TSLA"]);
    const state = chain({ config: null, delay: 0n, pool: EMPTY });
    const { transactions, words, from } = make({ name: "setup" }, state, byView);
    const data = transactions.map((t) => t.data.toLowerCase()).join();
    for (const view of Object.values(views)) expect(data).toContain(view.slice(2).toLowerCase());
    for (const token of [NVDA, TSLA]) expect(data).not.toContain(token.slice(2).toLowerCase());
    // launch:read says the same from the file and the record. Without the views it does not know the stocks.
    const text = fileText(builderFile(titleOf("setup"), words, from.address, transactions, 0));
    expect(readBatchFile(text, { ...RECORD, views }).words).toEqual(words);
    expect(() => readBatchFile(text, { ...RECORD, views: {} })).toThrow("does not write");
    // Coinbase's token in place of the view never gets into a file.
    expect(() => buildBatch({ name: "setup" }, own, a, HASH, state)).toThrow("take its view");
  });

  describe("and only our hub says which views are ours", () => {
    const CODE = "0x60aa" as Hex;
    const FORGED = getAddress(synthetic(0xee));
    const tokens = { NVDA, TSLA };
    /** `made`: what the hub answers. Every view, forged or not, has the same code and names the right token. */
    const clientOf = (made: Record<string, Address>) =>
      ({
        getCode: async () => CODE,
        readContract: async (call: { address: string; functionName: string; args?: string[] }) => {
          const { address: at, functionName, args = [] } = call;
          const isNvda = [views.NVDA, FORGED].some((x) => x === at) || args[0] === NVDA;
          if (functionName === "VIEW_CODEHASH") return keccak256(CODE);
          if (functionName === "registry") return PINNED.oracleRegistry.address;
          if (functionName === "viewOf") return made[isNvda ? "NVDA" : "TSLA"];
          if (functionName === "token") return isNvda ? NVDA : TSLA;
          return functionName === "oraclePaused" ? false : 1n;
        },
      }) as never;
    const skip = (token: Address) => {
      const args = [[token], [calendar.dayIdOf("2027-03-31")], true] as const;
      const data = encodeFunctionData({ abi: marketFactoryAbi, functionName: "setSkip", args });
      return [{ to: a.factory, data }];
    };
    const ask = (at: Address, made: Record<string, Address> = views, record: Views = views) =>
      madeByHub(clientOf(made), { addresses: a, views: record }, tokens, skip(at));

    test("the setup and a skip name every stock with its token, its view and the hub's word", async () => {
      const state = chain({ config: null, delay: 0n, pool: EMPTY });
      const { transactions } = make({ name: "setup" }, state, byView);
      expect(stocksIn(transactions, a)).toEqual([views.NVDA, views.TSLA]);
      const record = { addresses: a, views };
      const { lines, faults } = await madeByHub(clientOf(views), record, tokens, transactions);
      expect(faults).toEqual([]);
      const said = `stock           NVDA, Coinbase's token ${getAddress(NVDA)}, view ${views.NVDA}, made by our hub: yes`;
      expect(lines[0]).toBe(said);
      expect(lines).toHaveLength(2);
      expect((await ask(views.NVDA)).lines).toEqual([said]);
      expect(stocksIn([{ to: PINNED.usdg.address, data: "0x12345678" }], a)).toEqual([]);
    });

    test("a forged view with the same code and the right token is found", async () => {
      // In the file, in the record, or in both: the hub has another one.
      expect((await ask(FORGED)).lines[0]).toBe(
        `stock           UNKNOWN STOCK, view ${FORGED}, made by our hub: no`,
      );
      const both = await ask(FORGED, views, { ...views, NVDA: FORGED });
      expect(both.lines[0]).toContain(
        `view ${FORGED}, made by our hub: NO: the view is ${views.NVDA}`,
      );
      expect(both.faults).toHaveLength(1);
      // A hub that answers with another view than the predicted one is none of ours.
      expect((await ask(views.NVDA, { ...views, NVDA: FORGED })).faults).toHaveLength(1);
      expect((await ask(views.NVDA, { ...views, NVDA: zeroAddress })).lines[0]).toContain(
        "NO: the view is not made yet",
      );
    });

    test("without an RPC nothing is said to be checked", async () => {
      const record = { addresses: a, views };
      const read = await madeByHub(null, record, tokens, skip(views.NVDA));
      expect(read.isChecked).toBe(false);
      expect(read.lines[0]).toEndWith("made by our hub: NOT CHECKED");
      expect(await madeByHub(null, record, tokens, [])).toEqual({
        ...{ lines: [], faults: [], isChecked: true },
      });
    });
  });

  test("the known days are left out in one transaction of the guardian, with the source of each", () => {
    const day = (ticker: string, iso: string, reason: "split" | "dividend payment") => ({
      ...{ ticker, day: iso, reason, source: `https://example.org/${ticker}` },
      lookedUp: "2027-02-26",
    });
    const days = [
      day("NVDA", "2027-03-31", "dividend payment"),
      day("TSLA", "2027-04-05", "split"),
    ];
    const { from, transactions, words, notes } = make({ name: "skip-next", days }, chain(), byView);
    expect(from.role).toBe("guardian");
    expect(decoded(transactions)).toEqual([
      {
        ...{ to: a.factory, functionName: "setSkip" },
        args: [[views.NVDA, views.TSLA], days.map((d) => calendar.dayIdOf(d.day)), true],
      },
    ]);
    expect(words).toEqual([
      "1. NVDA is not listed for 2027-03-31.",
      "   TSLA is not listed for 2027-04-05.",
    ]);
    expect(notes[0]).toBe(
      "NVDA 2027-03-31: dividend payment. Looked up on 2027-02-26: https://example.org/NVDA",
    );
    expect(notes[2]).toContain("before the bell on 2027-03-30, 16:00 ET");
    expect(() => make({ name: "skip-next", days: [] }, chain(), byView)).toThrow("no day");
    // The guardian's opening batch has them too, after the pause; without a known day it only pauses.
    const start = make({ name: "guardian-start", days }, chain(), byView);
    expect(names(start.transactions)).toEqual(["setListingPaused", "setSkip"]);
    expect(start.notes[0]).toStartWith("NVDA 2027-03-31: dividend payment.");
    const none = make({ name: "guardian-start", days: [] }, chain(), byView);
    expect(names(none.transactions)).toEqual(["setListingPaused"]);
    const read = parseBatchArgs(["--skip-next"]);
    expect(read).toEqual({ kind: { name: "skip-next", days: [] }, manifest: undefined });
  });
});

test("a move to Coinbase's next registry is a proposal of the owner that says what it changes", () => {
  const { from, words, transactions, wait } = make({ name: "registry" });
  expect([from.role, names(transactions), wait]).toEqual(["owner", ["propose"], 3_600n]);
  const pinned = PINNED.oracleRegistry.address;
  expect(words[1]).toBe(
    `   - Views that are made from then on read Coinbase's registry at ${pinned}. The views that are there keep theirs.`,
  );
  // One that is not the pinned one stands out for every signer.
  const [propose] = transactions as [Transaction];
  const other = propose.data.replace(pinned.slice(2).toLowerCase(), "66".repeat(20)) as Hex;
  const made = fileOf(
    titleOf("registry"),
    owner.address,
    [{ ...propose, data: other }],
    a,
    0,
    VIEWS,
  );
  expect(readBatchFile(fileText(made), RECORD).words[1]).toContain("WHICH IS NOT THE ONE IN");
});

describe("the trial file", () => {
  const SAFE = getAddress(synthetic(0x5a));
  test("moves nothing: 0 ETH to the Safe itself, and a permission to spend 0 USDC", () => {
    const [toItself, approve] = tryCalls(SAFE);
    expect(toItself).toEqual({ to: SAFE, data: "0x" });
    expect(decoded([approve as Transaction])).toEqual([
      { to: PINNED.usdg.address, functionName: "approve", args: [SAFE, 0n] },
    ]);
    const made = fileOf("Closari try", SAFE, tryCalls(SAFE), null);
    expect(made.transactions.map(({ value }) => value)).toEqual(["0", "0"]);
    expect(readBatchFile(fileText(made), null).words).toEqual([
      "1. 0 ETH go from this Safe to itself: nothing changes.",
      `2. This Safe (${SAFE}) may take up to 0 USDC from this Safe.`,
    ]);
    const steps = trySteps(SAFE);
    expect(steps.map((step) => step.slice(0, 2))).toEqual(["1.", "2.", "3.", "4.", "5.", "6."]);
    expect(steps[2]).toContain('tab "Hashes"');
    expect(steps[3]).toContain("domain hash and the message hash");
  });

  test("is refused for one of the launch's multisigs", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "closari-try-")), "manifest.json");
    await Bun.write(path, JSON.stringify(completeJson()));
    for (const { address: at } of Object.values(m.multisigs))
      await expect(makeTry(at, () => {}, { LAUNCH_MANIFEST: path })).rejects.toThrow("throwaway");
  });

  test("its command line", () => {
    expect(parseTry(["--setup"])).toBeNull();
    expect(parseTry(["--try", "--safe", SAFE])).toEqual({ safe: SAFE });
    for (const wrong of [["--try"], ["--try", "--safe", "0x1"], ["--try", "--setup", SAFE]])
      expect(parseTry(wrong)).toContain("usage");
    expect(parseTry(["--try", "--safe", SAFE, "--setup"])).toContain("usage");
  });
});

describe("proposals in the timelock", () => {
  type State = 0 | 1 | 2 | 3;
  type Event = [block: number, id: Hex, state: State];
  const at = a.timelock;
  /** Proposals by block, and those executed 5 blocks later, behind a provider with ranges of `longest` blocks at most. */
  const node = (proposals: Event[], longest = Number.POSITIVE_INFINITY) => {
    const asked: [bigint, bigint][] = [];
    const client = {
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (Number(toBlock - fromBlock) + 1 > longest) throw new Error("range too long");
        asked.push([fromBlock, toBlock]);
        const inside = (block: number) => block >= fromBlock && block <= toBlock;
        const log = (eventName: string, id: Hex) => ({
          eventName,
          args: { id, executionData: "0x" },
        });
        return proposals.flatMap(([block, id, state]) => [
          ...(inside(block) ? [log("Proposed", id)] : []),
          ...(state === 3 && inside(block + 5) ? [log("Executed", id)] : []),
        ]);
      },
      readContract: async ({ functionName, args }: { functionName: string; args: [Hex] }) =>
        functionName === "readyTimestamp" ? 77n : proposals.find(([, id]) => id === args[0])?.[2],
    };
    return { client: client as never, asked };
  };
  const ids = (list: Operation[]) => list.map(({ id }) => id);

  test("that somebody can still execute are found, and done or cancelled ones are not", async () => {
    const { client } = node([
      [10, "0x01", 3],
      [11, "0x02", 0],
      [500, "0x03", 1],
      [999, "0x04", 2],
    ]);
    const { proposed, executed } = await operations(client, at, 10n, 999n);
    expect(await stillPending(client, at, proposed, 999n)).toEqual([
      { id: "0x03", ready: 77n },
      { id: "0x04", ready: 77n },
    ]);
    expect(ids(executed)).toEqual(["0x01"]);
  });

  test("are looked for in every block, however short the provider's ranges are", async () => {
    const all = [10, 137, 138, 990].map((b, i): Event => [b, `0x0${i}`, i % 2 ? 3 : 1]);
    for (const longest of [Number.POSITIVE_INFINITY, 1_000, 100, 7, 1]) {
      const { client, asked } = node(all, longest);
      const { proposed, executed } = await operations(client, at, 10n, 999n);
      expect(ids(proposed)).toEqual(all.map(([, id]) => id));
      expect(ids(executed)).toEqual(["0x01", "0x03"]);
      let next = 10n;
      for (const [from, to] of asked) {
        expect(from).toBe(next);
        next = to + 1n;
      }
      expect(next).toBe(1_000n);
    }
    // A long history is asked for in parts from the start, and a refusal is said.
    const long = node(all);
    await operations(long.client, at, 10n, 2n * LOG_SPAN + 50n);
    expect(long.asked.map(([from, to]) => to - from + 1n)).toEqual([LOG_SPAN, LOG_SPAN, 41n]);
    const lines: string[] = [];
    await operations(node(all, 30_000).client, at, 10n, 100_009n, (line) => lines.push(line));
    expect(lines).toEqual([
      "the RPC refused a search: now 12500 blocks at once, 8 requests at most",
    ]);
    // One that answers nothing is an error, never "nothing pending".
    await expect(operations(node(all, 0).client, at, 10n, 999n)).rejects.toThrow("too long");
  });

  test("come last in the check's output, the pending ones at the very end", () => {
    const pending = [{ id: "0x01" as Hex, ready: 1_798_459_200n }];
    const good = verdict(true, 2, 0, []);
    expect(good[0]).toBe("proposals       2 executed so far, each from a file of launch:batch");
    expect(good.at(-1)).toBe("everything is as the manifest says, and no proposal is pending");
    expect(verdict(true, 1, 0, pending).at(-1)).toBe(
      "1 PROPOSAL PENDING: anybody can execute 0x01 from 2026-12-28T12:00:00.000Z on. If nobody can explain it: " +
        "bun run launch:batch --cancel 0x01",
    );
    const all = verdict(false, 3, 1, [...pending, { id: "0x02", ready: 1_798_459_200n }]);
    expect(all.slice(1).map((line) => line.split(":")[0])).toEqual([
      "A VALUE DIFFERS FROM THE MANIFEST",
      "1 PROPOSAL RAN THAT NO FILE OF THIS CHECKOUT HAD",
      "2 PROPOSALS PENDING",
      "Anybody can execute 0x02 from 2026-12-28T12",
    ]);
    expect(all[0]).not.toContain("each from a file");
  });

  test("that were executed and that no file had are named", () => {
    const path = join(mkdtempSync(join(tmpdir(), "closari-noted-")), "8453-proposals.json");
    expect(readNoted(path)).toEqual([]);
    const note = (id: Hex, step = "setup") =>
      noteProposal(path, { id, step, manifestHash: HASH, words: [] });
    note("0x01");
    note("0x02");
    note("0x01", "again");
    expect(readNoted(path).map(({ id, step }) => [id, step])).toEqual([
      ["0x02", "setup"],
      ["0x01", "again"],
    ]);
    const executed = (["0x01", "0x03"] as Hex[]).map((id) => ({ id, executionData: "0x" as Hex }));
    expect(ids(strangers(executed, readNoted(path)))).toEqual(["0x03"]);
    expect(ids(strangers(executed, []))).toEqual(["0x01", "0x03"]);
  });
});

test("the command lines", () => {
  const read = (...argv: string[]) => parseBatchArgs(argv);
  const kind = (...argv: string[]) => {
    const parsed = read(...argv);
    return typeof parsed === "string" ? parsed : parsed.kind;
  };
  for (const name of ["setup", "final-delay", "test-deposit", "test-withdrawal", "fund"] as const)
    expect(kind(`--${name}`)).toEqual({ name });
  for (const name of ["budgets", "correct"] as const)
    for (const budgets of ["canary", "launch"] as const)
      expect(kind(`--${name}`, budgets)).toEqual({ name, budgets });
  expect(kind("--budgets")).toContain("canary or launch");
  expect(kind("--only", "tiers")).toEqual({ name: "tiers" });
  expect(kind("--top-up", "1500")).toEqual({ name: "top-up", amount: 1_500_000_000n });
  for (const wrong of ["0", "1500000000", "1,500", "1.5", "-3", ""])
    expect(kind("--top-up", wrong)).toContain("whole USDC");
  expect(kind("--deposit-cap", "10000")).toEqual({ name: "deposit-cap", cap: 10_000_000_000n });
  const both: Kind = { name: "deposit-cap", cap: 10_000_000_000n, withFinalDelay: true };
  expect(kind("--deposit-cap", "10000", "--with-final-delay")).toEqual(both);
  expect(kind("--with-final-delay", "--deposit-cap", "10000")).toEqual(both);
  expect(kind("--resume", "--with-final-delay")).toContain("goes with --deposit-cap");
  for (const wrong of ["0", "", "1,000", "0.5", "100000000"])
    expect(kind("--deposit-cap", wrong)).toContain("--deposit-cap takes whole USDC");
  // When the chain stood still nobody looks for addresses: the day is enough, and it has its reason.
  expect(kind("--void-day", "2027-03-10")).toEqual({
    ...{ name: "void", markets: [], day: "2027-03-10", reason: HALT_REASON },
  });
  expect(reasonProblem(HALT_REASON)).toBeNull();
  expect(kind("--void-day", "2027-03-10", "--reason", "Another one.")).toMatchObject({
    reason: "Another one.",
  });
  expect(kind("--void-day", "tomorrow")).toContain("--void-day takes a day");
  expect(kind("--close-deposits")).toEqual({ name: "close-deposits", cancel: [] });
  expect(kind("--withdraw", "1500.25")).toEqual({ name: "withdraw", shares: 1_500_250_000n });
  for (const shares of ["all", "now"] as const)
    expect(kind("--withdraw", shares)).toEqual({ name: "withdraw", shares });
  for (const wrong of ["", "1,500", "1.1234567", "-1", "ALL"])
    expect(kind("--withdraw", wrong)).toContain("a number of pool shares");
  expect(kind("--withdraw", "0")).toContain("more than 0");
  const id = `0x${"AB".repeat(32)}`;
  const cancel = { name: "cancel", id: id.toLowerCase() as Hex } as const;
  expect(kind("--cancel", id)).toEqual({ ...cancel, by: "guardian" });
  expect(kind("--cancel", id, "--by", "owner")).toEqual({ ...cancel, by: "owner" });
  expect(kind("--cancel", id, "--by", "treasury")).toContain("owner or guardian");
  expect(kind("--pause", "--by", "owner")).toContain("--by goes with --cancel");
  expect(kind("--cancel", "0x12")).toContain("the id of a proposal");
  const skip = { ticker: "NVDA", day: "2027-03-10" };
  expect(kind("--skip", "NVDA", "2027-03-10")).toEqual({ name: "skip", ...skip });
  expect(kind("--unskip", "all", "2027-03-10")).toEqual({ name: "unskip", ...skip, ticker: "all" });
  expect(kind("--skip", "NVDA", "2027-03-10..2027-03-31")).toEqual({
    ...{ name: "skip", ...skip, to: "2027-03-31" },
  });
  for (const wrong of [
    ...[["NVDA"], ["2027-03-10", "NVDA"], ["nvda", "2027-03-10"], ["NVDA", "10.3."]],
    ...[
      ["NVDA", "2027-03-10.."],
      ["NVDA", "2027-03-10..2027-03-31..2027-04-01"],
    ],
  ])
    expect(kind("--skip", ...wrong)).toContain("takes a ticker, or all, and a day");

  const [x, y] = [address(0x81), address(0x82)];
  expect(kind("--void", `${x},${y},${x}`, "--reason", "closed")).toEqual({
    ...{ name: "void", markets: [getAddress(x), getAddress(y)], reason: "closed" },
  });
  expect(kind("--void", x)).toContain("the reason is empty");
  expect(kind("--void", x, "--reason", "a_b")).toContain("may not hold");
  for (const wrong of ["", "0x12", `${x},`])
    expect(kind("--void", wrong, "--reason", "a")).toContain("address of a market");
  expect(kind("--pause", "--reason", "a")).toContain("goes with --void");

  expect(kind("--tiers")).toContain("unknown argument");
  expect(kind("--setup", "--fund")).toContain("one thing");
  expect(kind()).toContain("one thing");
  expect(read("--fund", "--manifest", "m.json")).toMatchObject({ manifest: "m.json" });

  expect(parsePhase([])).toEqual({ phase: { budgets: "canary" } });
  expect(parsePhase(["--budgets", "launch", "--delay", "final", "--manifest", "x"])).toEqual({
    ...{ manifest: "x", phase: { budgets: "launch", delay: "final" } },
  });
  for (const wrong of [["--delay", "48h"], ["--budgets"], ["--x", "y"]])
    expect(parsePhase(wrong)).toContain("usage");
});

const pad32 = (x: Address) => x.slice(2).toLowerCase().padStart(64, "0");
