// The multisigs' batches without a chain. scripts/test/e2e/setup.test.ts sends them through real Safes on a node.
import { describe, expect, test } from "bun:test";
import {
  calendar,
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
  getAddress,
  type Hex,
  keccak256,
  parseAbiParameters,
  stringToHex,
  zeroHash,
} from "viem";
import {
  type Batch,
  buildBatch,
  builderFile,
  type ChainState,
  type Kind,
  MODE,
  parseBatchArgs,
  proposal,
  timelockCalls,
} from "./batch.ts";
import { type CompleteManifest, launchInput, launchSessions, PINNED } from "./input.ts";
import { outOfOrder } from "./make-batch.ts";
import { parsePhase, pendingProposals, proposedIds } from "./post-config.ts";
import { predict } from "./predict.ts";
import { type RawManifest, synthetic, syntheticManifest } from "./testing.ts";
import {
  reasonHash,
  reasonProblem,
  type VoidMarket,
  voidEntry,
  voidProblem,
  voidSteps,
} from "./void.ts";

const address = (byte: number) => synthetic(byte) as Address;
const manifest = (change?: (raw: RawManifest) => void) =>
  syntheticManifest(change) as CompleteManifest;
const m = manifest();
const { addresses: a } = predict(m.deployer, m.clsr.stakingDeployer);
const TREASURY = m.multisigs.treasury.address;
const HASH = keccak256("0x01");
const EMPTY = { supply: 0n, navDeposit: 0n, navInstant: 0n, freeCash: 0n, unbooked: 0n };
const TESTED = {
  ...EMPTY,
  ...{ supply: 5_000_000n, navDeposit: 5_012_500n, navInstant: 5_012_500n, freeCash: 5_012_500n },
};
const chain = (change: Partial<ChainState> = {}): ChainState => ({
  delay: 3_600n,
  stakingIsLive: false,
  pool: TESTED,
  ...change,
});
const make = (kind: Kind, state = chain(), of = m): Batch => buildBatch(kind, of, a, HASH, state);
const names = (calls: { to: Address; data: Hex }[]) =>
  calls.map(({ data }) => {
    for (const abi of [
      timelock.timelockAbi,
      stockTokenAllowListAbi,
      marketFactoryAbi,
      housePoolAbi,
    ])
      try {
        return decodeFunctionData({ abi: abi as never, data }).functionName as string;
      } catch {}
    return data.slice(0, 10);
  });
const launched = (raw: RawManifest) => {
  raw.clsr.token = synthetic(0x71);
  raw.clsr.holder = synthetic(0x72);
  raw.staking.tiers = ["1", "10", "100"].map((t) => `${t}${"0".repeat(21)}`);
};

describe("the setup batch", () => {
  const setup = make({ name: "setup" }, chain({ delay: 0n, pool: EMPTY }));

  test("is one transaction of the owner: propose without a delay, and execute", () => {
    expect(setup.from).toEqual({ role: "owner", address: m.multisigs.owner.address });
    expect(names(setup.transactions)).toEqual(["propose", "execute"]);
    expect(setup.transactions.map(({ to }) => to)).toEqual([a.timelock, a.timelock]);
    expect(setup.later).toEqual([]);
    const abi = timelock.timelockAbi;
    const [propose, execute] = setup.transactions.map(
      ({ data }) => decodeFunctionData({ abi, data }).args as readonly unknown[],
    );
    expect(propose?.[0]).toBe(MODE);
    expect(propose?.[2]).toBe(0n);
    expect(execute).toEqual(propose?.slice(0, 2) as never);
  });

  test("holds every setting in the order of the design, and the delay comes last", () => {
    const words = [
      /^Trading calendar: 34 days from 2027-02-10 to 2027-03-31, 0 of them closed\.$/,
      /^NVDA: price feed .* \(unchanged\), tie band 0\.5%, volatility 3%, .* 140 USDG \(above\) and 140 USDG \(range\), listed\.$/,
      /^TSLA: .*volatility 3\.8%/,
      /^PLTR: .*volatility 4\.1%/,
      /^Markets of a day: strikes at -1\.5%, \+1\.5% and range edges at -1\.5%, \+1\.5%/,
      /^Trading fee: 0\.25%, and up to 2\.5% more/,
      /^Bounties: 2 USDG for settling a close, 1 USDG/,
      /^Pool limits: at most 5% of the pool for one market and 50% for all open ones; exit fee 0\.25%\.$/,
      /^Bounty for listing: 1 USDG\.$/,
      /^The timelock's delay becomes 1 h\.$/,
    ];
    expect(setup.words).toHaveLength(words.length);
    for (const [i, word] of words.entries()) expect(setup.words[i]).toMatch(word);
  });

  test("sets the staking tiers only when staking is there to take them", () => {
    const calls = (live: boolean, of = manifest(launched)) => timelockCalls("setup", of, a, live);
    expect(calls(true)).toHaveLength(11);
    expect(calls(false)).toHaveLength(10);
    expect(calls(true, m)).toHaveLength(10); // no tiers in the manifest yet
    expect(calls(true).at(-1)?.to).toBe(a.timelock);
    // A call to an address without code succeeds and does nothing.
    expect(() => timelockCalls("tiers", manifest(launched), a, false)).toThrow(
      "staking is not live",
    );
    expect(() => timelockCalls("tiers", m, a, true)).toThrow("staking.tiers is null");
    expect(timelockCalls("tiers", manifest(launched), a, true)).toHaveLength(1);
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
    const early = manifest(
      (raw) => (raw.staking.tiers = ["1", "2", "3"].map((t) => t + "0".repeat(21))),
    );
    expect(launchInput(early, HASH).config.tiers).toEqual([]);
  });

  test("keeps strikes and range edges apart", () => {
    const of = manifest((raw) => (raw.template = { strikeBps: [-200, 100], edgeBps: [-300, 300] }));
    const { words } = make({ name: "setup" }, chain({ delay: 0n }), of);
    expect(words[4]).toMatch(/strikes at -2%, \+1% and range edges at -3%, \+3%/);
  });
});

describe("the owner's later batches", () => {
  test("are proposed with the delay in force, and executed by anybody after it", () => {
    for (const [name, delay] of [
      ["budgets", 3_600n],
      ["final-delay", 3_600n],
      ["budgets", 172_800n],
    ] as const) {
      const batch = make({ name }, chain({ delay }));
      expect(names(batch.transactions)).toEqual(["propose"]);
      expect(names(batch.later)).toEqual(["execute"]);
      expect(batch.wait).toBe(delay);
      const { args } = decodeFunctionData({
        abi: timelock.timelockAbi,
        data: batch.transactions[0]?.data as Hex,
      });
      expect(args?.[2]).toBe(delay);
      // The id that the timelock gives the proposal, which the alert names.
      const [mode, executionData] = args as [Hex, Hex];
      const packed = `${mode}${keccak256(executionData).slice(2)}` as Hex;
      expect(batch.id).toBe(keccak256(packed));
    }
    expect(make({ name: "final-delay" }).words).toEqual(["The timelock's delay becomes 48 h."]);
  });

  test("raise the budgets of the stocks whose budget changes, and refuse when none does", () => {
    const { words } = make({ name: "budgets" });
    expect(words).toHaveLength(3);
    expect(words[0]).toContain("250 USDG (above) and 250 USDG (range)");
    const same = (...tickers: string[]) =>
      manifest((raw) => {
        for (const t of tickers)
          Object.assign(raw.assets[t], { budgetAbove: "140000000", budgetRange: "140000000" });
      });
    const one = make({ name: "budgets" }, chain(), same("NVDA", "PLTR"));
    expect(one.words.map((w) => w.slice(0, 5))).toEqual(["TSLA:"]);
    const none = () => make({ name: "budgets" }, chain(), same("NVDA", "TSLA", "PLTR"));
    expect(none).toThrow("nothing changes");
  });

  test("a proposal waits for no other one, and its salt ties it to its manifest and its step", () => {
    const { executionData } = proposal([], "budgets", HASH);
    const [, opData] = decodeAbiParameters(
      parseAbiParameters("(address,uint256,bytes)[], bytes"),
      executionData,
    );
    const [predecessor, salt] = decodeAbiParameters(parseAbiParameters("bytes32, bytes32"), opData);
    expect(predecessor).toBe(zeroHash);
    expect(salt).not.toBe(zeroHash);
    const id = (hash: Hex, name: "budgets" | "final-delay") =>
      buildBatch({ name }, m, a, hash, chain()).id;
    expect(id(HASH, "budgets")).toBe(id(HASH, "budgets"));
    expect(id(zeroHash, "budgets")).not.toBe(id(HASH, "budgets"));
  });
});

describe("the pool's money", () => {
  const calls = (kind: Kind, state = chain(), of = m) =>
    make(kind, state, of).transactions.map(({ to, data }) => {
      const abi = to === a.pool ? housePoolAbi : to === a.router ? feeRouterAbi : iUSDGAbi;
      const { functionName, args } = decodeFunctionData({ abi: abi as Abi, data });
      return { to, functionName, args };
    });

  test("goes in by approve and deposit, and the shares go to the depositor", () => {
    const opening = make({ name: "test-deposit" }, chain({ pool: EMPTY }));
    expect(opening.from).toEqual({ role: "treasury", address: TREASURY });
    expect(opening.words[0]).toBe(
      `10 USDG go into the pool. The shares go to the depositor, ${TREASURY}.`,
    );
    const [allow, deposit] = calls({ name: "test-deposit" }, chain({ pool: EMPTY }));
    expect(allow).toEqual({
      ...{ to: PINNED.usdg.address, functionName: "approve", args: [a.pool, 10_000_000n] },
    });
    // The opening deposit gives 1,000 shares to nobody; the rest must arrive to the unit.
    expect(deposit).toMatchObject({ functionName: "deposit" });
    expect(deposit?.args).toEqual([10_000_000n, TREASURY, 9_999_000n]);
  });

  test("the rest makes up the opening amount, and asks for 99% of today's shares", () => {
    const [, deposit] = calls({ name: "fund" });
    const rest = 5_000_000_000n - TESTED.freeCash;
    const least = (((rest * TESTED.supply) / TESTED.navDeposit) * 99n) / 100n;
    expect(deposit?.args).toEqual([rest, TREASURY, least]);
    const full = { ...TESTED, freeCash: 5_000_000_000n };
    expect(() => make({ name: "fund" }, chain({ pool: full }))).toThrow("use --top-up");
    const [, more] = calls({ name: "top-up", amount: 1_500_000_000n }, chain({ pool: full }));
    expect(more?.args?.[0]).toBe(1_500_000_000n);
    const broken = { ...TESTED, navDeposit: 0n };
    expect(() => make({ name: "fund" }, chain({ pool: broken }))).toThrow("no value");
  });

  test("a part of the test deposit comes back to the depositor", () => {
    const pool = { ...TESTED, supply: 10_000_000n, navInstant: 10_025_000n };
    const [back, ...more] = calls({ name: "test-withdrawal" }, chain({ pool }));
    expect(more).toEqual([]);
    // Half of 10.025 USDG, less 1%.
    expect(back).toEqual({
      ...{ to: a.pool, functionName: "withdrawInstant", args: [5_000_000n, TREASURY, 4_962_375n] },
    });
    expect(() => make({ name: "test-withdrawal" }, chain({ pool: EMPTY }))).toThrow(
      "no test deposit",
    );
    // A million shares stay in: a withdrawal below that is refused, with the way to leave for good.
    const leaves = (supply: bigint) => () =>
      make({ name: "test-withdrawal" }, chain({ pool: { ...pool, supply } }));
    expect(leaves(6_000_000n)).not.toThrow();
    expect(leaves(5_999_999n)).toThrow(/fewer than 1000000 shares.*use the queue/);
    expect(leaves(5_000_000n)).toThrow("use the queue");
  });

  test("USDG that was sent with a plain transfer is booked once there are shares to take it", () => {
    const at = (pool: Partial<ChainState["pool"]>) =>
      chain({ pool: { ...TESTED, unbooked: 5_000_000_000n, ...pool } });
    const [book, ...more] = calls({ name: "book" }, at({}));
    expect(more).toEqual([]);
    expect(book).toMatchObject({ to: a.pool, functionName: "bookTransfer" });
    const { words, from } = make({ name: "book" }, at({}));
    expect(words[0]).toStartWith("5,000 USDG that reached the pool by a plain transfer count");
    expect(from.address).toBe(TREASURY);
    expect(() => make({ name: "book" }, at({ supply: 1_000_000n }))).not.toThrow();
    for (const supply of [0n, 999_999n])
      expect(() => make({ name: "book" }, at({ supply }))).toThrow(
        "Make a normal deposit, then book",
      );
    expect(() => make({ name: "book" }, at({ unbooked: 0n }))).toThrow("nothing to book");
  });

  test("another depositor than the treasury signs for the pool; the bounties stay the treasury's", () => {
    const other = manifest((raw) => (raw.pool.depositor = synthetic(0x21)));
    const fund = make({ name: "fund" }, chain(), other);
    expect(fund.from).toEqual({ role: "owner", address: address(0x21) });
    expect(fund.words[0]).toContain(address(0x21));
    const bounties = make({ name: "bounties" }, chain(), other);
    expect(bounties.from).toEqual({ role: "treasury", address: TREASURY });
    expect(bounties.transactions.map(({ to }) => to)).toEqual([PINNED.usdg.address, a.router]);
    expect(bounties.words).toEqual(["5,000 USDG go into the fund that pays the bounties."]);
  });
});

test("the guardian's batches stop and resume listing", () => {
  for (const [name, paused] of [
    ["pause", true],
    ["resume", false],
  ] as const) {
    const batch = make({ name });
    expect(batch.from.address).toBe(m.multisigs.guardian.address);
    const data = batch.transactions[0]?.data as Hex;
    expect(decodeFunctionData({ abi: marketFactoryAbi, data })).toEqual({
      functionName: "setListingPaused",
      args: [paused],
    });
  }
});

describe("the order of the steps", () => {
  const says = (kind: Kind, state: Partial<ChainState>, pending = 0) =>
    outOfOrder(kind, chain(state), Array(pending).fill({ id: "0x" }));

  test("is held to", () => {
    const before = { delay: 0n, pool: EMPTY };
    expect(says({ name: "setup" }, before)).toBeNull();
    expect(says({ name: "setup" }, {})).toContain("has run already");
    expect(says({ name: "setup" }, before, 1)).toContain("cancel it before the setup");
    for (const name of ["budgets", "final-delay", "fund", "test-deposit", "resume"] as const)
      expect(says({ name }, before)).toContain("the setup comes before");
    expect(says({ name: "pause" }, before, 1)).toBeNull();
    expect(says({ name: "void", markets: [], reason: "" }, before, 1)).toBeNull();
    for (const name of ["budgets", "final-delay", "tiers"] as const) {
      expect(says({ name }, {})).toBeNull();
      expect(says({ name }, {}, 1)).toContain("a proposal is pending");
    }
    expect(says({ name: "test-deposit" }, { pool: EMPTY })).toBeNull();
    expect(says({ name: "test-deposit" }, {})).toContain("is done");
    expect(says({ name: "fund" }, { pool: EMPTY })).toContain("make the test deposit");
    expect(says({ name: "top-up", amount: 1n }, { pool: EMPTY })).toContain(
      "make the test deposit",
    );
    const untouched = { ...TESTED, supply: 10_000_000n };
    expect(says({ name: "fund" }, { pool: untouched })).toContain(
      "take a part of the test deposit back",
    );
    expect(says({ name: "fund" }, {})).toBeNull();
  });
});

describe("the file for Safe's Transaction Builder", () => {
  const { transactions, words, from } = make({ name: "final-delay" });
  const file = builderFile("final-delay", words, from.address, transactions, 1_798_000_000_000);

  test("is for this chain and this Safe, and carries plain calls", () => {
    expect(file).toMatchObject({ version: "1.0", chainId: "4663" });
    expect(file.meta.createdFromSafeAddress).toBe(from.address);
    expect(file.meta.description).toBe("The timelock's delay becomes 48 h.");
    expect(file.transactions).toEqual([
      {
        ...{ to: a.timelock, value: "0", data: transactions[0]?.data as Hex },
        ...{ contractMethod: null, contractInputsValues: null },
      },
    ]);
  });

  test("has the checksum that the builder works out", () => {
    // Its own way of writing the file down (safe-global/safe-react-apps, tx-builder, src/lib/checksum.ts).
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
    const { checksum, ...meta } = file.meta;
    const text = write({ ...file, meta: { ...meta, name: null } });
    expect(checksum).toBe(keccak256(stringToHex(text)));
    // After a trip through JSON as well, which is how the builder sees it.
    const read = JSON.parse(JSON.stringify(file));
    delete read.meta.checksum;
    expect(keccak256(stringToHex(write({ ...read, meta: { ...read.meta, name: null } })))).toBe(
      checksum,
    );
  });
});

describe("proposals that wait in the timelock", () => {
  type State = 0 | 1 | 2 | 3;
  const at = a.timelock;
  /** Proposals by block, behind a provider that takes ranges of `longest` blocks at most. */
  const node = (proposals: [block: number, id: Hex, state: State][], longest = Infinity) => {
    const asked: [bigint, bigint][] = [];
    const client = {
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        if (Number(toBlock - fromBlock) + 1 > longest) throw new Error("range too long");
        asked.push([fromBlock, toBlock]);
        return proposals
          .filter(([block]) => block >= fromBlock && block <= toBlock)
          .map(([, id]) => ({ args: { id } }));
      },
      readContract: async ({ functionName, args }: { functionName: string; args: [Hex] }) =>
        functionName === "readyTimestamp" ? 77n : proposals.find(([, id]) => id === args[0])?.[2],
    };
    return { client: client as never, asked };
  };

  test("are found, and done or cancelled ones are not", async () => {
    const all: [number, Hex, State][] = [
      [10, "0x01", 3],
      [11, "0x02", 0],
      [500, "0x03", 1],
      [999, "0x04", 2],
    ];
    const { client } = node(all);
    expect(await pendingProposals(client, at, 10n, 999n)).toEqual([
      { id: "0x03", ready: 77n },
      { id: "0x04", ready: 77n },
    ]);
  });

  test("are looked for in every block, however short the provider's ranges are", async () => {
    const all = [10, 137, 138, 999].map((b, i): [number, Hex, State] => [b, `0x0${i}`, 1]);
    for (const longest of [Infinity, 1_000, 100, 7, 1]) {
      const { client, asked } = node(all, longest);
      expect(await proposedIds(client, at, 10n, 999n)).toEqual(all.map(([, id]) => id));
      let next = 10n;
      for (const [from, to] of asked) {
        expect(from).toBe(next);
        next = to + 1n;
      }
      expect(next).toBe(1_000n);
    }
    // One that answers nothing is an error, never "nothing pending".
    await expect(proposedIds(node(all, 0).client, at, 10n, 999n)).rejects.toThrow("too long");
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
    expect(from.address).toBe(m.multisigs.guardian.address);
    // `cast keccak "<the text>"`, which docs/guardian-voids.md tells readers to run.
    const hash = keccak256(new TextEncoder().encode(REASON));
    const abi = marketFactoryAbi;
    expect(transactions.map(({ data }) => decodeFunctionData({ abi, data }))).toEqual(
      [x, y].map((at) => ({ functionName: "guardianVoid", args: [at, hash] })) as never,
    );
    expect(transactions.every(({ to }) => to === a.factory)).toBe(true);
    expect(words).toHaveLength(2);
  });

  test("gives the entry for the public list, and the time that is left", () => {
    expect(voidEntry(market(), REASON, NOW)).toBe(
      `- **2026-12-28**: NVDA, trading day 2026-12-28, market \`${getAddress(x)}\`. ` +
        `Reason: "${REASON}" \`reasonHash\`: \`${reasonHash(REASON)}\``,
    );
    const early = market({ address: y, haltTs: 1_798_464_600n });
    const steps = voidSteps([market(), early], REASON, NOW);
    expect(steps.filter((line) => line.startsWith("- **"))).toHaveLength(2);
    expect(steps.at(-1)).toContain("before 2026-12-28T13:30:00Z");
    expect(steps.findIndex((l) => l.startsWith("1. Publish"))).toBeLessThan(
      steps.findIndex((l) => l.startsWith("2. Then sign")),
    );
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

  test("its command line", () => {
    const read = (...argv: string[]) => parseBatchArgs(argv);
    expect(read("--void", `${x},${y},${x}`, "--reason", REASON)).toEqual({
      kind: { name: "void", markets: [getAddress(x), getAddress(y)], reason: REASON },
      manifest: undefined,
    });
    expect(read("--void", x)).toContain("the reason is empty");
    expect(read("--void", x, "--reason")).toContain("the reason is empty");
    expect(read("--void", x, "--reason", "a_b")).toContain("may not hold");
    for (const wrong of ["", "0x12", `${x},`])
      expect(read("--void", wrong, "--reason", REASON)).toContain("address of a market");
    expect(read("--pause", "--reason", REASON)).toContain("goes with --void");
  });
});

test("the command lines", () => {
  const kind = (...argv: string[]) => {
    const parsed = parseBatchArgs(argv);
    return typeof parsed === "string" ? parsed : parsed.kind;
  };
  for (const name of ["setup", "final-delay", "test-deposit", "test-withdrawal", "fund"] as const)
    expect(kind(`--${name}`)).toEqual({ name });
  expect(kind("--budgets", "canary")).toEqual({ name: "setup" });
  expect(kind("--budgets", "launch")).toEqual({ name: "budgets" });
  expect(kind("--only", "tiers")).toEqual({ name: "tiers" });
  expect(kind("--top-up", "1500")).toEqual({ name: "top-up", amount: 1_500_000_000n });
  for (const wrong of ["0", "1500000000", "1,500", "1.5", "-3", ""])
    expect(kind("--top-up", wrong)).toContain("whole USDG");
  expect(kind("--budgets")).toContain("canary or launch");
  expect(kind("--tiers")).toContain("unknown argument");
  expect(kind("--setup", "--fund")).toContain("one thing");
  expect(kind()).toContain("one thing");
  expect(parseBatchArgs(["--fund", "--manifest", "m.json"])).toMatchObject({ manifest: "m.json" });

  expect(parsePhase([])).toEqual({ phase: { budgets: "canary", delay: "launch" } });
  expect(parsePhase(["--budgets", "launch", "--delay", "final", "--manifest", "x"])).toEqual({
    ...{ manifest: "x", phase: { budgets: "launch", delay: "final" } },
  });
  for (const wrong of [["--delay", "48h"], ["--budgets"], ["--x", "y"]])
    expect(parsePhase(wrong)).toContain("usage");
});
