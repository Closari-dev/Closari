import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  parseAbi,
  toEventSelector,
} from "viem";
import {
  calendar,
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  timelock,
} from "../src/index.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const lower = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const A = (n: number) => getAddress(lower(n));
const C = {
  timelock: A(0x10),
  factory: A(0x11),
  calendar: A(0x12),
  allowList: A(0x13),
  pool: A(0x14),
  oracle: A(0x15),
  router: A(0x16),
  staking: A(0x17),
};
const TOKEN = A(0x21);
const FEED = A(0x31);
const known = { ...C, assets: new Map([[TOKEN, { ticker: "NVDA", feed: FEED }]]) };
type Call = timelock.TimelockCall;
const call = (to: Address, data: Hex, value = 0n): Call => ({ to, value, data });

const CALLS = {
  type: "tuple[]",
  components: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
  ],
} as const;
/** The two forms solady's Timelock takes: the calls alone, and with `opData` (a predecessor and a salt). */
const plain = (calls: Call[]) => encodeAbiParameters([CALLS], [calls]);
const salted = (calls: Call[]) =>
  encodeAbiParameters([CALLS, { type: "bytes" }], [calls, `0x${"00".repeat(64)}`]);

const words = (c: Call) => timelock.inWords(c, known);
const of = (to: Address, abi: unknown, functionName: string, args: unknown[]) =>
  words(call(to, encodeFunctionData({ abi, functionName, args } as never)));
const setAsset = (over: object = {}) =>
  encodeFunctionData({
    abi: stockTokenAllowListAbi,
    functionName: "setAsset",
    args: [
      TOKEN,
      {
        clFeed: FEED,
        tickPrice8: 50_000_000,
        tieBandBps: 50,
        volBps: 300,
        budgetAbove: 140_000_000n,
        budgetRange: 130_500_000n,
        listed: true,
        ...over,
      },
    ],
  });

describe("solady's Timelock", () => {
  test("the events have the signatures of the installed contract", () => {
    const src = readFileSync(join(ROOT, "node_modules/solady/src/accounts/Timelock.sol"), "utf8");
    for (const name of ["Proposed", "Executed", "Cancelled", "MinDelaySet"]) {
      const event = timelock.timelockAbi.find((x) => x.type === "event" && x.name === name);
      expect(src).toContain(toEventSelector(event as never));
    }
  });

  test("a batch is read with and without a salt; what cannot be read is null, never an empty batch", () => {
    const calls = [call(C.pool, "0x1234"), call(A(0), "0x", 5n)];
    expect(timelock.callsOf(plain(calls))).toEqual(calls);
    expect(timelock.callsOf(salted(calls))).toEqual(calls);
    for (const bad of ["0x", "0x1234", plain(calls).slice(0, 200)] as Hex[])
      expect(timelock.callsOf(bad)).toBeNull();
  });
});

describe("a call of a proposal in words", () => {
  test("the calls that weaken the timelock itself say so", () => {
    const t = (functionName: string, args: unknown[]) =>
      of(C.timelock, timelock.timelockAbi, functionName, args);
    expect(t("setMinDelay", [172_800n])).toBe("The timelock's delay becomes 48 h.");
    expect(t("setMinDelay", [5_400n])).toBe("The timelock's delay becomes 1 h 30 min.");
    expect(t("setMinDelay", [59n])).toBe("The timelock's delay becomes 59 s.");
    expect(t("setMinDelay", [0n])).toBe(
      "THE TIMELOCK'S DELAY BECOMES 0: later changes take effect at once.",
    );
    expect(t("setRole", [A(9), 3n, false])).toBe(
      `${A(9)} LOSES the right to cancel the timelock's proposals.`,
    );
    expect(t("setRole", [A(9), 1n, true])).toBe(
      `${A(9)} gets the right to make the timelock's proposals.`,
    );
    expect(t("setRole", [A(9), 0n, true])).toBe(
      `${A(9)} gets the right to give and take the timelock's roles without a wait.`,
    );
    expect(t("setRole", [A(9), 7n, true])).toBe(`${A(9)} gets role 7 of the timelock.`);
    // solady reads address zero as the timelock itself.
    const zero = encodeFunctionData({
      abi: timelock.timelockAbi,
      functionName: "setMinDelay",
      args: [0n],
    });
    expect(words(call(A(0), zero))).toContain("DELAY BECOMES 0");
  });

  test("an asset: another price feed than the one in use is called out", () => {
    expect(words(call(C.allowList, setAsset()))).toBe(
      `NVDA: price feed ${FEED} (unchanged), tie band 0.5%, volatility 3%, strike step 0.5 USD, budget per market 140 USDC (above) and 130.5 USDC (range), listed.`,
    );
    expect(words(call(C.allowList, setAsset({ clFeed: A(0xee) })))).toStartWith(
      `NVDA: ANOTHER PRICE FEED, ${A(0xee)} instead of ${FEED}, tie band`,
    );
    expect(words(call(C.allowList, setAsset({ listed: false })))).toEndWith(
      ", not listed any more.",
    );
    // Written the same way whoever gives them: signers compare addresses by eye.
    expect(words(call(C.allowList, setAsset({ clFeed: lower(0xee) })))).toContain(A(0xee));
    expect(words(call(lower(0xdead), "0x"))).toContain(A(0xdead));
    const none = { ...C, assets: new Map() };
    expect(timelock.inWords(call(C.allowList, setAsset()), none)).toStartWith(
      `A NEW ASSET, token ${TOKEN}: price feed ${FEED}, tie band`,
    );
  });

  test("the other settings", () => {
    expect(of(C.pool, housePoolAbi, "setLimits", [200, 5_000, 50])).toBe(
      "Pool limits: at most 2% of the pool for one market and 50% for all open ones; exit fee 0.5%.",
    );
    const cap = (x: bigint) => of(C.pool, housePoolAbi, "setDepositCap", [x]);
    expect(cap(1_000_000_000n)).toBe(
      "Deposits by everybody are open while the pool is worth up to 1,000 USDC with them.",
    );
    expect(cap(1_234_567_500_000n)).toContain("up to 1,234,567.5 USDC");
    expect(cap(0n)).toBe("Only the treasury can deposit.");
    expect(of(C.factory, marketFactoryAbi, "setFees", [100, 300])).toBe(
      "Trading fee: 1%, and up to 3% more before the halt.",
    );
    expect(of(C.factory, marketFactoryAbi, "setListingBounty", [1_000_000n])).toBe(
      "Bounty for listing: 1 USDC.",
    );
    const bps = [-150, 150];
    expect(of(C.factory, marketFactoryAbi, "setTemplate", [bps, bps])).toBe(
      "Markets of a day: strikes at -1.5%, +1.5% and range edges at -1.5%, +1.5% of the reference price.",
    );
    expect(of(C.factory, marketFactoryAbi, "setTemplate", [[0], []])).toBe(
      "Markets of a day: one strike at the reference price, and no range.",
    );
    expect(of(C.factory, marketFactoryAbi, "setTemplate", [bps, []])).toBe(
      "Markets of a day: strikes at -1.5%, +1.5% of the reference price, and no range.",
    );
    expect(of(C.oracle, settlementOracleAbi, "setBounties", [2_000_000n, 1_000_000n])).toBe(
      "Bounties: 2 USDC for settling a close, 1 USDC for settling its markets.",
    );
    expect(of(C.router, feeRouterAbi, "setTreasury", [A(7)])).toBe(
      `The treasury's part of the fees goes to ${A(7)}.`,
    );
    const clsr = [1_000n, 10_000n, 100_000n].map((x) => x * 10n ** 18n);
    expect(of(C.staking, clsrStakingAbi, "setTiers", [clsr])).toBe(
      "Staking tiers: 1000, 10000 and 100000 CLSR.",
    );
    const days = ["2026-12-24", "2026-12-25", "2026-12-28"].map(calendar.dayIdOf);
    const open = { openTs: 1n, closeTs: 2n };
    const closed = { openTs: 0n, closeTs: 0n };
    expect(
      of(C.calendar, exchangeCalendarAbi, "setSessions", [days, [open, closed, open]]),
    ).toStartWith(
      "Trading calendar: 3 days from 2026-12-24 to 2026-12-28, 1 of them closed, 2 OF THEM NOT AS THIS CHECKOUT'S CALENDAR HAS THEM: 2026-12-24: ",
    );
  });

  describe("the trading hours", () => {
    const isos = ["2026-12-24", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"];
    const days = isos.map(calendar.dayIdOf);
    const own = isos.map((iso) => {
      const s = calendar.sessionFor(iso) as calendar.Session;
      return { openTs: BigInt(s.openTs), closeTs: BigInt(s.closeTs) };
    });
    const says = (d: number[], sessions: { openTs: bigint; closeTs: bigint }[]) =>
      of(C.calendar, exchangeCalendarAbi, "setSessions", [d, sessions]);

    test("that are the calendar's are said to be", () => {
      expect(timelock.sessionFaults(days, own)).toEqual([]);
      expect(says(days, own)).toBe(
        "Trading calendar: 5 days from 2026-12-24 to 2026-12-31, 0 of them closed, all as this checkout's calendar has them.",
      );
      // A closed Saturday, and a holiday.
      const closed = { openTs: 0n, closeTs: 0n };
      const free = ["2026-12-25", "2026-12-26"].map(calendar.dayIdOf);
      expect(timelock.sessionFaults(free, [closed, closed])).toEqual([]);
    });

    test("that are an hour late are named, each with both times, and never pass for the usual ones", () => {
      const late = own.map((s) => ({ openTs: s.openTs + 3_600n, closeTs: s.closeTs + 3_600n }));
      const faults = timelock.sessionFaults(days, late);
      expect(faults).toHaveLength(5);
      expect(faults[0]).toBe(
        "2026-12-24: trading ends and the session opens at 10:30 ET, close at 14:00 ET; the calendar has 09:30 ET and 13:00 ET",
      );
      expect(says(days, late)).toContain(
        "5 OF THEM NOT AS THIS CHECKOUT'S CALENDAR HAS THEM: 2026-12-24: ",
      );
      expect(says(days, late)).toEndWith("; and 2 more.");
      // One second, on one day, is a difference as well.
      const almost = own.with(3, {
        ...(own[3] as (typeof own)[0]),
        openTs: (own[3]?.openTs ?? 0n) + 1n,
      });
      expect(timelock.sessionFaults(days, almost)).toEqual([
        "2026-12-30: trading ends and the session opens at 09:30:01 ET, close at 16:00 ET; the calendar has 09:30 ET and 16:00 ET",
      ]);
    });

    test("of another date, a day too many, a day too few and lists that do not fit are faults", () => {
      const [monday, tuesday] = [days[1] as number, own[2] as (typeof own)[0]];
      expect(timelock.sessionFaults([monday], [tuesday])).toEqual([
        "2026-12-28: trading ends and the session opens at 2026-12-29 09:30 ET, close at 2026-12-29 16:00 ET; the calendar has 09:30 ET and 16:00 ET",
      ]);
      expect(timelock.sessionFaults([monday], [{ openTs: 0n, closeTs: 0n }])).toEqual([
        "2026-12-28: closed; the calendar has 09:30 ET and 16:00 ET",
      ]);
      expect(timelock.sessionFaults([calendar.dayIdOf("2026-12-26")], [tuesday])[0]).toEndWith(
        "; the calendar has a closed day",
      );
      expect(timelock.sessionFaults(days, own.slice(1))).toEqual([
        "5 days and 4 sessions, which do not belong together",
      ]);
      // Beyond the tables nobody can say, and that is no yes.
      expect(timelock.sessionFaults([calendar.dayIdOf("2028-01-03")], [tuesday])[0]).toEndWith(
        "; the calendar does not reach that day",
      );
    });

    test("trading days that a list leaves out in between are counted", () => {
      const without = <T>(list: T[]) => list.filter((_, i) => i !== 2);
      expect(says(without(days), without(own))).toBe(
        "Trading calendar: 4 days from 2026-12-24 to 2026-12-31, 0 of them closed, all as this checkout's calendar has them. 1 trading day in between is not in it.",
      );
    });
  });

  test("a call it does not know is never left out: address, function and value are given", () => {
    const erc20 = parseAbi(["function transfer(address, uint256)"]);
    const data = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [A(1), 2n] });
    expect(words(call(A(0xdead), data, 3n * 10n ** 18n))).toBe(
      `AN UNKNOWN CALL to ${A(0xdead)}, function 0xa9059cbb. It sends 3 ETH.`,
    );
    expect(words(call(C.pool, "0x12345678"))).toBe(
      "AN UNKNOWN CALL to HousePool, function 0x12345678.",
    );
    expect(words(call(C.pool, "0x"))).toBe("AN UNKNOWN CALL to HousePool, without data.");
    // A function of one of our contracts that has no sentence of its own.
    expect(of(C.pool, housePoolAbi, "approve", [A(1), 5n])).toBe(`HousePool.approve(${A(1)}, 5).`);
  });

  const encoded = (abi: unknown, functionName: string, args: unknown[]) =>
    encodeFunctionData({ abi, functionName, args } as never);
  const routine: Record<string, Call> = {
    "MarketFactory.setFees": call(C.factory, encoded(marketFactoryAbi, "setFees", [25, 100])),
    "MarketFactory.setListingBounty": call(
      C.factory,
      encoded(marketFactoryAbi, "setListingBounty", [1_000_000n]),
    ),
    "MarketFactory.setTemplate": call(
      C.factory,
      encoded(marketFactoryAbi, "setTemplate", [[150], [-150, 150]]),
    ),
    "SettlementOracle.setBounties": call(
      C.oracle,
      encoded(settlementOracleAbi, "setBounties", [2_000_000n, 1_000_000n]),
    ),
    "ClsrStaking.setTiers": call(C.staking, encoded(clsrStakingAbi, "setTiers", [[1n, 2n, 3n]])),
  };
  const t = (functionName: string, args: unknown[]) =>
    call(C.timelock, encoded(timelock.timelockAbi, functionName, args));
  const alarming: Record<string, Call> = {
    "Timelock.setMinDelay": t("setMinDelay", [3_600n]),
    "Timelock.setRole": t("setRole", [A(9), 9n, true]),
    "StockTokenAllowList.setAsset": call(C.allowList, setAsset()),
    "HousePool.setLimits": call(C.pool, encoded(housePoolAbi, "setLimits", [500, 5_000, 25])),
    // It lets more of other people's money in.
    "HousePool.setDepositCap": call(
      C.pool,
      encoded(housePoolAbi, "setDepositCap", [1_000_000_000n]),
    ),
    "FeeRouter.setTreasury": call(C.router, encoded(feeRouterAbi, "setTreasury", [A(0xee)])),
    "ExchangeCalendar.setSessions": call(
      C.calendar,
      encoded(exchangeCalendarAbi, "setSessions", [[20_800], [{ openTs: 1n, closeTs: 2n }]]),
    ),
  };
  const judged = (c: Call, by = known) => timelock.judged(c, by);

  // "A NEW ASSET" and another treasury counted as harmless, and four calls hid them.
  test("every call that the timelock can make is classed; what no one classed is alarming", () => {
    expect([...Object.keys(routine), ...Object.keys(alarming)].sort()).toEqual(
      [...timelock.SENTENCES.keys()].sort(),
    );
    for (const c of Object.values(routine)) expect(judged(c).alarm).toBe(false);
    for (const c of Object.values(alarming)) expect(judged(c).alarm).toBe(true);
    const others = [
      call(A(0xdead), "0x"),
      call(C.pool, "0x12345678"),
      call(C.pool, encoded(housePoolAbi, "approve", [A(1), 5n])),
      call(C.pool, encoded(housePoolAbi, "bookTransfer", [])),
      // A routine call to the wrong contract, and one that sends ETH.
      call(C.pool, routine["MarketFactory.setFees"]?.data as Hex),
      { ...(routine["MarketFactory.setFees"] as Call), value: 1n },
    ];
    for (const c of others) expect(judged(c).alarm).toBe(true);
    for (const c of [...others, ...Object.values(routine), ...Object.values(alarming)])
      expect(judged(c).text).toBe(words(c));
  });

  test("no alarming call is hidden behind harmless ones", () => {
    const harmless = Array.from({ length: 12 }, () =>
      judged(routine["MarketFactory.setFees"] as Call),
    );
    const none = { ...C, assets: new Map() };
    for (const alarm of [
      ...Object.values(alarming).map((c) => judged(c)),
      judged(call(C.allowList, setAsset({ clFeed: A(0xee) }))),
      judged(call(C.allowList, setAsset()), none),
    ]) {
      const text = timelock.summary([...harmless, alarm]);
      expect(text).toStartWith(alarm.text);
      expect(text).toEndWith("And 9 more.");
    }
    expect(timelock.summary(harmless.slice(0, 2))).toBe(
      harmless
        .slice(0, 2)
        .map((w) => w.text)
        .join(" "),
    );
  });

  test("nor behind other alarming ones: all are in the text, or it begins with how many are not", () => {
    const asset = judged(call(C.allowList, setAsset()));
    const treasury = judged(alarming["FeeRouter.setTreasury"] as Call);
    const six = timelock.summary([
      ...Array.from({ length: 5 }, () => judged(alarming["HousePool.setLimits"] as Call)),
      treasury,
      judged(routine["ClsrStaking.setTiers"] as Call),
    ]);
    expect(six).toContain(treasury.text);
    expect(six).toEndWith("And 1 more.");
    const many = timelock.summary([...Array.from({ length: 30 }, () => asset), treasury]);
    const shown = many.split("NVDA: ").length - 1;
    expect(shown).toBeGreaterThan(2);
    expect(many).toStartWith(
      `31 CALLS THAT CAN DO HARM, AND ONLY ${shown} OF THEM ARE IN THIS TEXT. READ THEM ALL. `,
    );
    // It fits a chat message, together with the rest of the alert.
    expect(many.length).toBeLessThan(1_500);
    // One call with a very long argument does not take the place of the others.
    const long = judged(
      call(C.factory, encoded(marketFactoryAbi, "setTemplate", [Array(5_000).fill(150), []])),
    );
    const cut = timelock.summary([{ ...long, alarm: true }, treasury]);
    expect(cut).toContain(treasury.text);
    expect(cut.length).toBeLessThan(1_500);
  });

  test("every function that only the timelock may call has a sentence of its own", () => {
    const dir = join(ROOT, "contracts/src");
    const guarded: string[] = [];
    for (const file of readdirSync(dir).filter((x) => x.endsWith(".sol"))) {
      const src = readFileSync(join(dir, file), "utf8");
      for (const m of src.matchAll(/function (\w+)\([^)]*\)([^{;]*)\{([^}]*)/g))
        if (/onlyTimelock/.test(m[2] ?? "") || /msg\.sender != timelock/.test(m[3] ?? ""))
          guarded.push(`${file.replace(".sol", "")}.${m[1]}`);
    }
    expect(guarded).toHaveLength(10);
    expect(guarded.filter((g) => !timelock.SENTENCES.has(g))).toEqual([]);
  });
});
