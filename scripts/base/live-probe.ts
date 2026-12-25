// Runs this build's contracts against the real Base in one read-only call: no key, no transaction, nothing is created.
// The launch happens inside an `eth_call`, in its real order, with the real stock tokens, Coinbase's oracle registry,
// Chainlink's feeds, Permit2 and USDC: the twelve steps of the deploy, a view for every stock, the setup as one batch through
// the timelock, the opening deposit, a listed day and one bought share for each stock. Stock forge cannot do this: it does
// not know Base's B20 precompiles. It also says what each step costs as a transaction.
//
// Usage: bun run scripts/base/live-probe.ts        (BASE_RPC names another node; the default is Base's public one)
// It needs `forge build`, and a node that takes state and block overrides in eth_call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { calendar as sessionsOf } from "@closari/core";
import {
  type Abi,
  type Address,
  concat,
  createPublicClient,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  getCreate2Address,
  type Hex,
  http,
  keccak256,
  pad,
  size,
  stringToHex,
  toHex,
  zeroAddress,
} from "viem";
import assets from "../../contracts/config/assets.8453.json";
import chain from "../../contracts/config/chain.8453.json";

/** The folder of the build. launch:deploy and launch:check name their own. */
let OUT = join(import.meta.dir, "../../contracts/out");
/** The largest gas limit that Base takes for one transaction (EIP-7825). */
export const TX_GAS_MAX = 16_777_216n;
/** Where the runner's code stands during the call: an address that nobody uses. It plays every role. */
const RUNNER = getAddress("0x000000000000000000000000000000C105A21000");
export type ProbeStock = {
  token: string;
  clFeed: string;
  tickPrice8: number;
  tieBandBps: number;
  volBps: number;
  budget: bigint;
};
/** What the setup sets. launch:deploy takes it from the launch manifest. */
export type ProbeValues = {
  stocks: Readonly<Record<string, ProbeStock>>;
  strikeBps: readonly number[];
  edgeBps: readonly number[];
  fees: readonly [base: number, ramp: number];
  bounties: readonly [close: bigint, batch: bigint, listing: bigint];
  limits: readonly [budget: number, reserved: number, exitFee: number];
  delay: bigint;
  opening: bigint;
};
/** The plan of the launch, for a run without a manifest. */
const PLAN: ProbeValues = {
  stocks: Object.fromEntries(
    Object.entries(assets.assets).map(([ticker, asset]) => [
      ticker,
      {
        ...asset,
        ...{ tickPrice8: assets.tickPrice8, tieBandBps: assets.tieBandBps, budget: 3_000_000n },
        volBps: assets.volBps[ticker as keyof typeof assets.volBps],
      },
    ]),
  ),
  ...{ strikeBps: [0], edgeBps: [], fees: [25, 250], bounties: [20_000n, 10_000n, 10_000n] },
  ...{ limits: [500, 2_000, 25], delay: 3_600n, opening: 100_000_000n },
};

type Links = Record<string, Record<string, { start: number; length: number }[]>>;
type Artifact = { abi: Abi; bytecode: { object: string; linkReferences: Links } };
/** Contracts whose file has another name. */
const FILES: Readonly<Record<string, string>> = { IB20Factory: "IB20" };
const artifact = (name: string): Artifact =>
  JSON.parse(
    readFileSync(join(OUT, `${FILES[name] ?? name}.sol`, `${name}.json`), "utf8"),
  ) as Artifact;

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

type Step = {
  what: string;
  to: Address;
  data: Hex;
  check?: (ret: Hex) => string | null;
  /** A transaction of the launch, whose whole cost is worth knowing. */
  isTx?: true;
};

/**
 * A step's gas as a transaction of its own: what it used, 21,000 and its data. The runner's creations already hold the
 * 32,000 of a creation and the price of the code's words. The floor is that of EIP-7623. What the call has touched before is
 * cheaper than in a transaction of its own, by 2,600 at most for each account and 2,100 for each slot.
 */
export function txGas(gasUsed: bigint, data: Hex): bigint {
  const zeros = BigInt((data.slice(2).match(/../g) ?? []).filter((b) => b === "00").length);
  const others = BigInt(size(data)) - zeros;
  const usual = 21_000n + zeros * 4n + others * 16n + gasUsed;
  const floor = 21_000n + 10n * (zeros + 4n * others);
  if (usual > floor) return usual;
  return floor;
}

/** ERC-7821 with a predecessor and a salt, as solady's Timelock reads it. */
const MODE: Hex = "0x0100000000007821000100000000000000000000000000000000000000000000";
const batchOf = (calls: readonly { to: Address; data: Hex }[]): Hex =>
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

export async function probe(
  rpc = process.env.BASE_RPC ?? "https://mainnet.base.org",
  { values = PLAN, out = OUT }: { values?: ProbeValues; out?: string } = {},
) {
  OUT = out;
  const stocks = Object.keys(values.stocks);
  const cash = values.opening + 1_000_000_000n;
  const client = createPublicClient({ transport: http(rpc, { timeout: 60_000 }) });
  const steps: Step[] = [];
  // A contract's nonce starts at 1; its n-th creation follows from it.
  let nonce = 1n;
  const next = (ahead = 0n) => getContractAddress({ from: RUNNER, nonce: nonce + ahead });
  const libraries: Record<string, Address> = {};
  const create = (name: string, args: unknown[] = []): Address => {
    const { abi } = artifact(name);
    const at = next();
    nonce += 1n;
    const data = args.length
      ? encodeDeployData({ abi, bytecode: linked(name, libraries), args })
      : linked(name, libraries);
    steps.push({ what: `create ${name}`, to: zeroAddress, data, isTx: true });
    return at;
  };
  const call = (
    what: string,
    to: Address,
    name: string,
    fn: string,
    args: unknown[],
    check?: Step["check"],
    isTx?: true,
  ) => {
    const { abi } = artifact(name);
    steps.push({
      what,
      to,
      data: encodeFunctionData({ abi, functionName: fn, args }),
      check,
      isTx,
    });
  };
  const answer = (name: string, fn: string, ret: Hex): unknown =>
    decodeFunctionResult({ abi: artifact(name).abi, functionName: fn, data: ret });
  const equals =
    (name: string, fn: string, want: unknown): Step["check"] =>
    (ret) => {
      const got = answer(name, fn, ret);
      return String(got).toLowerCase() === String(want).toLowerCase() ? null : `${fn}: ${got}`;
    };

  // The feeds stand still at weekends. The call's clock is a minute after the newest of the three rounds, so that a day can
  // be listed whenever this runs.
  const feedAbi = artifact("AggregatorV3Interface").abi;
  const rounds = await Promise.all(
    stocks.map(
      (s) =>
        client.readContract({
          address: getAddress((values.stocks[s] as ProbeStock).clFeed),
          abi: feedAbi,
          functionName: "latestRoundData",
        }) as Promise<readonly [bigint, bigint, bigint, bigint, bigint]>,
    ),
  );
  const now = rounds.reduce((t, r) => (r[3] > t ? r[3] : t), 0n) + 60n;
  // The real sessions of the half-year that begins on the next UTC day: two quarters are the most that a manifest has.
  const isoOf = (ts: bigint) => new Date(Number(ts) * 1_000).toISOString().slice(0, 10);
  const sessions = sessionsOf.sessionsBetween(isoOf(now + 86_400n), isoOf(now + 183n * 86_400n));
  const day = sessions[0]?.dayId;
  if (day === undefined) throw new Error("core's calendar has no session after the newest round");

  const usdc = getAddress(chain.usdg.address);
  libraries.PriorMath = create("PriorMath");
  libraries.MarketSettlement = create("MarketSettlement");
  const marketImpl = create("LMSRMarket", [usdc, getAddress(chain.permit2.address)]);
  const timelock = create("Timelock");
  const roles = [RUNNER];
  call(
    ...(["Timelock.initialize", timelock, "Timelock", "initialize"] as const),
    [0n, zeroAddress, roles, roles, roles],
    undefined,
    true,
  );
  const [calendar, hub, allowList, pool, router, oracle, factory] = [
    0n,
    1n,
    2n,
    3n,
    4n,
    5n,
    6n,
  ].map(next) as [Address, Address, Address, Address, Address, Address, Address];
  const registry = getAddress(chain.oracleRegistry.address);
  const viewCode = (token: Address): Hex =>
    concat([
      linked("StockView", libraries),
      encodeAbiParameters([{ type: "address" }, { type: "address" }], [token, registry]),
    ]);
  create("ExchangeCalendar", [timelock, factory]);
  create("StockViews", [getAddress(chain.b20Factory), registry, timelock]);
  // The code hash of a view depends on the hub's address alone. It is read from the chain in the step before it is used,
  // so the allow-list is made with the value that a view of this hub has: filled in below, from a dry call.
  const viewHash = await viewCodeHash(client, [...steps], hub);
  create("StockTokenAllowList", [hub, viewHash, timelock]);
  create("HousePool", [usdc, router, factory, timelock, RUNNER]);
  create("FeeRouter", [usdc, pool, factory, oracle, timelock, RUNNER]);
  create("SettlementOracle", [factory, router, timelock]);
  create("MarketFactory", [
    {
      calendar,
      allowList,
      pool,
      oracle,
      router,
      staking: RUNNER,
      marketImpl,
      timelock,
      guardian: RUNNER,
    },
  ]);

  // The factory has no code, so its answers are the only proof of it: yes for each stock, no for an ordinary contract and
  // for an address that only has the prefix of a B20 token.
  const factoryAbi = artifact("IB20Factory").abi;
  const asks = [
    ...stocks.map((s) => [s, getAddress((values.stocks[s] as ProbeStock).token), true] as const),
    ["USDC", usdc, false] as const,
    [
      "an empty B20 address",
      getAddress("0xb200000000000000000000000000000000001234"),
      false,
    ] as const,
  ];
  for (const [what, at, want] of asks)
    steps.push({
      what: `factory knows ${what}: ${want}`,
      to: getAddress(chain.b20Factory),
      data: encodeFunctionData({ abi: factoryAbi, functionName: "isB20Initialized", args: [at] }),
      check: (ret) => (BigInt(ret) === (want ? 1n : 0n) ? null : `isB20Initialized: ${ret}`),
    });
  const views: Record<string, Address> = {};
  for (const s of stocks) {
    const b20 = getAddress((values.stocks[s] as ProbeStock).token);
    const view = getCreate2Address({ from: hub, salt: pad("0x00"), bytecode: viewCode(b20) });
    views[s] = view;
    call(
      ...([`${s}: view`, hub, "StockViews", "create"] as const),
      [b20],
      equals("StockViews", "create", view),
      true,
    );
    call(
      `${s}: viewOf`,
      hub,
      "StockViews",
      "viewOf",
      [b20, registry],
      equals("StockViews", "viewOf", view),
    );
    call(`${s}: token()`, view, "StockView", "token", [], equals("StockView", "token", b20));
    call(
      `${s}: registry()`,
      view,
      "StockView",
      "registry",
      [],
      equals("StockView", "registry", registry),
    );
    call(`${s}: paused`, view, "StockView", "oraclePaused", []);
    call(
      `${s}: isGenuine`,
      allowList,
      "StockTokenAllowList",
      "isGenuine",
      [view],
      equals("StockTokenAllowList", "isGenuine", true),
    );
  }

  // The setup batch, as the owner proposes it and anybody executes it. No Safe is between here.
  const of = (to: Address, name: string, fn: string, args: unknown[]) => ({
    to,
    data: encodeFunctionData({ abi: artifact(name).abi, functionName: fn, args }),
  });
  const setup = batchOf([
    of(calendar, "ExchangeCalendar", "setSessions", [
      sessions.map((s) => s.dayId),
      sessions.map(({ openTs, closeTs }) => ({ openTs: BigInt(openTs), closeTs: BigInt(closeTs) })),
    ]),
    ...stocks.map((s) =>
      of(allowList, "StockTokenAllowList", "setAsset", [
        views[s],
        {
          clFeed: getAddress((values.stocks[s] as ProbeStock).clFeed),
          tickPrice8: values.stocks[s]?.tickPrice8,
          tieBandBps: values.stocks[s]?.tieBandBps,
          volBps: values.stocks[s]?.volBps,
          budgetAbove: values.stocks[s]?.budget,
          budgetRange: values.stocks[s]?.budget,
          listed: true,
        },
      ]),
    ),
    of(factory, "MarketFactory", "setTemplate", [values.strikeBps, values.edgeBps]),
    of(factory, "MarketFactory", "setFees", [...values.fees]),
    of(oracle, "SettlementOracle", "setBounties", values.bounties.slice(0, 2)),
    of(pool, "HousePool", "setLimits", [...values.limits]),
    of(factory, "MarketFactory", "setListingBounty", [values.bounties[2]]),
    of(timelock, "Timelock", "setMinDelay", [values.delay]),
  ]);
  const what = `setup of ${sessions.length} days`;
  call(`${what}: propose`, timelock, "Timelock", "propose", [MODE, setup, 0n], undefined, true);
  call(`${what}: execute`, timelock, "Timelock", "execute", [MODE, setup], undefined, true);

  const erc20 = artifact("IUSDG").abi;
  const usdcCall = (what: string, fn: string, args: unknown[], check?: Step["check"]) =>
    steps.push({
      what,
      to: usdc,
      data: encodeFunctionData({ abi: erc20, functionName: fn, args }),
      check,
    });
  usdcCall("USDC balance", "balanceOf", [RUNNER], equals("IUSDG", "balanceOf", cash));
  const approve = (spender: Address): Hex =>
    concat(["0x095ea7b3", pad(spender), toHex(2n ** 256n - 1n, { size: 32 })]);
  steps.push({ what: "USDC approve pool", to: usdc, data: approve(pool) });
  call("the opening deposit", pool, "HousePool", "deposit", [values.opening, RUNNER, 0n]);

  for (const s of stocks) {
    const view = views[s] as Address;
    call(`${s}: listDay`, factory, "MarketFactory", "listDay", [view, day], undefined, true);
    const market = predictMarket(factory, marketImpl, view, day);
    call(
      `${s}: market`,
      factory,
      "MarketFactory",
      "isMarket",
      [market],
      equals("MarketFactory", "isMarket", true),
    );
    steps.push({ what: `${s}: USDC approve market`, to: usdc, data: approve(market) });
    call(`${s}: buy one share`, market, "LMSRMarket", "buy", [
      1,
      1_000_000n,
      2n ** 256n - 1n,
      2n ** 64n - 1n,
      zeroAddress,
    ]);
    call(
      `${s}: shares`,
      market,
      "LMSRMarket",
      "shares",
      [RUNNER, 1],
      equals("LMSRMarket", "shares", 1_000_000n),
    );
  }
  const results = await run(client, steps, { usdc, cash, time: now });
  return { steps, results, views, hub, now };
}

/** The market factory's clones: LibClone.cloneDeterministic with keccak256(token, dayId, index) as the salt. */
function predictMarket(factory: Address, impl: Address, token: Address, dayId: number): Address {
  const salt = keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint32" }, { type: "uint256" }],
      [token, dayId, 0n],
    ),
  );
  const bytecode =
    `0x602c3d8160093d39f33d3d3d3d363d3d37363d73${impl.slice(2).toLowerCase()}5af43d3d93803e602a57fd5bf3` as Hex;
  return getCreate2Address({ from: factory, salt, bytecode });
}

type Result = { ok: boolean; gasUsed: bigint; ret: Hex };
async function run(
  client: ReturnType<typeof createPublicClient>,
  steps: readonly Step[],
  { usdc, cash = 0n, time }: { usdc?: Address; cash?: bigint; time?: bigint } = {},
): Promise<readonly Result[]> {
  const runner = JSON.parse(readFileSync(join(OUT, "LiveProbe.sol/LiveProbe.json"), "utf8")) as {
    abi: Abi;
    deployedBytecode: { object: Hex };
  };
  // USDC for the runner, for the length of the call: FiatToken keeps balances in the mapping of slot 9.
  const slot = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [RUNNER, 9n]),
  );
  const overrides: Record<string, unknown> = {
    [RUNNER]: { code: runner.deployedBytecode.object, nonce: "0x1", balance: toHex(10n ** 18n) },
  };
  if (usdc) overrides[usdc] = { stateDiff: { [slot]: toHex(cash, { size: 32 }) } };
  const data = encodeFunctionData({
    abi: runner.abi,
    functionName: "run",
    args: [steps.map(({ to, data }) => ({ to, data }))],
  });
  const params: unknown[] = [{ to: RUNNER, data, gas: toHex(150_000_000n) }, "latest", overrides];
  if (time) params.push({ time: toHex(time) });
  const ret = (await client.request({ method: "eth_call", params } as never)) as Hex;
  return decodeFunctionResult({
    abi: runner.abi,
    functionName: "run",
    data: ret,
  }) as readonly Result[];
}

async function viewCodeHash(
  client: ReturnType<typeof createPublicClient>,
  before: Step[],
  hub: Address,
): Promise<Hex> {
  const { abi } = artifact("StockViews");
  const ask = {
    what: "VIEW_CODEHASH",
    to: hub,
    data: encodeFunctionData({ abi, functionName: "VIEW_CODEHASH" }),
  };
  const results = await run(client, [...before, ask]);
  const last = results[before.length];
  if (!last?.ok) throw new Error(`the hub was not made: step ${results.findIndex((r) => !r.ok)}`);
  return last.ret;
}

/** What failed or needs more gas than one transaction may use; empty when all went through. */
export const faultsOf = ({
  steps,
  results,
}: Pick<Awaited<ReturnType<typeof probe>>, "steps" | "results">): string[] =>
  steps.flatMap((step, i) => {
    const r = results[i];
    if (!r?.ok) return [`${step.what}: ${r ? `it fails with ${r.ret}` : "not reached"}`];
    const fault = step.check?.(r.ret);
    if (fault) return [`${step.what}: ${fault}`];
    const gas = step.isTx ? txGas(r.gasUsed, step.data) : 0n;
    return gas > TX_GAS_MAX ? [`${step.what}: ${gas} gas`] : [];
  });

if (import.meta.main) {
  const { steps, results, views, now } = await probe();
  let bad = 0;
  steps.forEach((step, i) => {
    const r = results[i];
    const fault = !r?.ok ? `FAILED ${r?.ret ?? "not reached"}` : (step.check?.(r.ret) ?? null);
    if (fault) bad += 1;
    console.log(
      `${fault ? "BAD" : "ok "} ${step.what.padEnd(30)} gas ${String(r?.gasUsed ?? 0n).padStart(9)} ${fault ?? ""}`,
    );
  });
  console.log("views in this probe (not the launch's):", views);
  console.log(`the call's clock: ${new Date(Number(now) * 1000).toISOString()}`);
  console.log("as transactions of their own, with their data:");
  steps.forEach((step, i) => {
    if (!step.isTx) return;
    const gas = txGas(results[i]?.gasUsed ?? 0n, step.data);
    if (gas > TX_GAS_MAX) bad += 1;
    const share = `${((Number(gas) / Number(TX_GAS_MAX)) * 100).toFixed(1)}%`;
    console.log(`    ${step.what.padEnd(32)} ${String(gas).padStart(9)} ${share.padStart(6)}`);
  });
  console.log(`one transaction may use ${TX_GAS_MAX}`);
  if (bad) process.exitCode = 1;
}
