// Runs this build's contracts against the real Base in one read-only call: no key, no transaction, nothing is created.
// The whole stack is made inside an `eth_call`, with the real stock tokens, Coinbase's oracle registry, Chainlink's feeds,
// Permit2 and USDC. Then every launch stock gets its view, enters the allow-list and is listed for a day, and one share of
// each market is bought. Stock forge cannot do this: it does not know Base's B20 precompiles.
//
// Usage: bun run scripts/base/live-probe.ts        (BASE_RPC names another node; the default is Base's public one)
// It needs `forge build`, and a node that takes state and block overrides in eth_call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
  toHex,
  zeroAddress,
} from "viem";
import assets from "../../contracts/config/assets.8453.json";
import chain from "../../contracts/config/chain.8453.json";

const OUT = join(import.meta.dir, "../../contracts/out");
/** The largest gas limit that Base takes for one transaction (EIP-7825). */
export const TX_GAS_MAX = 16_777_216n;
/** Where the runner's code stands during the call: an address that nobody uses. It plays every role. */
const RUNNER = getAddress("0x000000000000000000000000000000C105A21000");
const STOCKS = ["NVDA", "TSLA", "PLTR"] as const;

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

type Step = { what: string; to: Address; data: Hex; check?: (ret: Hex) => string | null };

export async function probe(rpc = process.env.BASE_RPC ?? "https://mainnet.base.org") {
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
    steps.push({ what: `create ${name}`, to: zeroAddress, data });
    return at;
  };
  const call = (
    what: string,
    to: Address,
    name: string,
    fn: string,
    args: unknown[],
    check?: Step["check"],
  ) => {
    const { abi } = artifact(name);
    steps.push({ what, to, data: encodeFunctionData({ abi, functionName: fn, args }), check });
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
    STOCKS.map(
      (s) =>
        client.readContract({
          address: getAddress(assets.assets[s].clFeed),
          abi: feedAbi,
          functionName: "latestRoundData",
        }) as Promise<readonly [bigint, bigint, bigint, bigint, bigint]>,
    ),
  );
  const now = rounds.reduce((t, r) => (r[3] > t ? r[3] : t), 0n) + 60n;
  // A made-up day, two hours or more away, with a normal session inside one UTC day.
  const day = now / 86_400n + 1n;
  const openTs = day * 86_400n + 13n * 3_600n;

  const usdc = getAddress(chain.usdg.address);
  libraries.PriorMath = create("PriorMath");
  libraries.MarketSettlement = create("MarketSettlement");
  const marketImpl = create("LMSRMarket", [usdc, getAddress(chain.permit2.address)]);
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
  create("ExchangeCalendar", [RUNNER, factory]);
  create("StockViews", [getAddress(chain.b20Factory), registry, RUNNER]);
  // The code hash of a view depends on the hub's address alone. It is read from the chain in the step before it is used,
  // so the allow-list is made with the value that a view of this hub has: filled in below, from a dry call.
  const viewHash = await viewCodeHash(client, [...steps], hub);
  create("StockTokenAllowList", [hub, viewHash, RUNNER]);
  create("HousePool", [usdc, router, factory, RUNNER, RUNNER]);
  create("FeeRouter", [usdc, pool, factory, oracle, RUNNER, RUNNER]);
  create("SettlementOracle", [factory, router, RUNNER]);
  create("MarketFactory", [
    {
      calendar,
      allowList,
      pool,
      oracle,
      router,
      staking: RUNNER,
      marketImpl,
      timelock: RUNNER,
      guardian: RUNNER,
    },
  ]);

  call("setSessions", calendar, "ExchangeCalendar", "setSessions", [
    [Number(day)],
    [{ openTs, closeTs: openTs + 23_400n }],
  ]);
  call("setTemplate", factory, "MarketFactory", "setTemplate", [[0], []]);
  call("setLimits", pool, "HousePool", "setLimits", [500, 2_000, 25]);
  const erc20 = artifact("IUSDG").abi;
  const usdcCall = (what: string, fn: string, args: unknown[], check?: Step["check"]) =>
    steps.push({
      what,
      to: usdc,
      data: encodeFunctionData({ abi: erc20, functionName: fn, args }),
      check,
    });
  usdcCall("USDC balance", "balanceOf", [RUNNER], equals("IUSDG", "balanceOf", 1_000_000_000n));
  const approve = (spender: Address): Hex =>
    concat(["0x095ea7b3", pad(spender), toHex(2n ** 256n - 1n, { size: 32 })]);
  steps.push({ what: "USDC approve pool", to: usdc, data: approve(pool) });
  call("deposit 100 USDC", pool, "HousePool", "deposit", [100_000_000n, RUNNER, 0n]);

  // The factory has no code, so its answers are the only proof of it: yes for each stock, no for an ordinary contract and
  // for an address that only has the prefix of a B20 token.
  const factoryAbi = artifact("IB20Factory").abi;
  const asks = [
    ...STOCKS.map((s) => [s, getAddress(assets.assets[s].token), true] as const),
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
  for (const s of STOCKS) {
    const { token, clFeed } = assets.assets[s];
    const b20 = getAddress(token);
    const view = getCreate2Address({ from: hub, salt: pad("0x00"), bytecode: viewCode(b20) });
    views[s] = view;
    call(`${s}: view`, hub, "StockViews", "create", [b20], equals("StockViews", "create", view));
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
    call(`${s}: setAsset`, allowList, "StockTokenAllowList", "setAsset", [
      view,
      {
        clFeed: getAddress(clFeed),
        tickPrice8: assets.tickPrice8,
        tieBandBps: assets.tieBandBps,
        volBps: assets.volBps[s],
        budgetAbove: 3_000_000n,
        budgetRange: 3_000_000n,
        listed: true,
      },
    ]);
    call(`${s}: listDay`, factory, "MarketFactory", "listDay", [view, Number(day)]);
    const market = predictMarket(factory, marketImpl, view, Number(day));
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
  const results = await run(client, steps, { usdc, time: now });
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
  { usdc, time }: { usdc?: Address; time?: bigint } = {},
): Promise<readonly Result[]> {
  const runner = JSON.parse(readFileSync(join(OUT, "LiveProbe.sol/LiveProbe.json"), "utf8")) as {
    abi: Abi;
    deployedBytecode: { object: Hex };
  };
  // 1,000 USDC for the runner, for the length of the call: FiatToken keeps balances in the mapping of slot 9.
  const slot = keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [RUNNER, 9n]),
  );
  const overrides: Record<string, unknown> = {
    [RUNNER]: { code: runner.deployedBytecode.object, nonce: "0x1", balance: toHex(10n ** 18n) },
  };
  if (usdc) overrides[usdc] = { stateDiff: { [slot]: toHex(1_000_000_000n, { size: 32 }) } };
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
  const largest = results.reduce((m, r) => (r.gasUsed > m ? r.gasUsed : m), 0n);
  console.log(`largest step: ${largest} gas; one transaction may use ${TX_GAS_MAX}`);
  if (bad) process.exitCode = 1;
}
