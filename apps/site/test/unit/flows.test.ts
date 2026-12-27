import { describe, expect, setSystemTime, test } from "bun:test";
import { clsrStakingAbi, lMSRMarketAbi } from "@closari/core";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  type Hex,
  hashDomain,
  type PublicClient,
  parseSignature,
  WaitForTransactionReceiptTimeoutError,
  type WalletClient,
} from "viem";
import { type ApiClient, ApiError } from "../../src/live/api/client.ts";
import type { BuildRequest, BuildResponse, TypedDataJson } from "../../src/live/api/types.ts";
import type { Contracts } from "../../src/live/chain/discover.ts";
import type { MarketSettings, Shown } from "../../src/live/chain/settings.ts";
import type { LiveConfig } from "../../src/live/config.ts";
import { entryOf } from "../../src/live/pool-state.ts";
import { type Gate, Stopped } from "../../src/live/tx/actions.ts";
import {
  type BuyInput,
  buy,
  claim,
  claimBuilder,
  claimWithdrawal,
  deposit,
  ensureAllowance,
  type FlowDeps,
  proveRelayFill,
  QUOTE_MS,
  RelayRefused,
  requestWithdraw,
  sell,
  sendSignedBuy,
  signApiKeyLink,
  stake,
  unstake,
  withdrawInstant,
} from "../../src/live/tx/flows.ts";
import { GuardError, intentFromApi, intentHash } from "../../src/live/tx/guard.ts";
import { deadlineFor, maxTotalFor, minNetFor, minOut } from "../../src/live/tx/order.ts";
import { SLOW_TEXT, type TxStep, UNKNOWN_TEXT } from "../../src/live/tx/send.ts";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const ACCOUNT = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
const MARKET = A(0x111);
const MARKET2 = A(0x112);
const BUILDER = A(0x9);
const SALT: Hex = `0x${"01".repeat(32)}`;
const TX: Hex = `0x${"aa".repeat(32)}`;
const RELAY_TX: Hex = `0x${"bb".repeat(32)}`;
const SIG: Hex = `0x${"cc".repeat(32)}${"0d".repeat(32)}1b`;
const WITNESS_TYPE_STRING =
  "ClosariTrade witness)ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)TokenPermissions(address token,uint256 amount)";

const contracts: Contracts & { clsr: Address } = {
  factory: A(1),
  pool: A(2),
  staking: A(3),
  router: A(4),
  oracle: A(5),
  usdg: A(6),
  clsr: A(7),
  permit2: null,
  witnessTypeString: null,
};
const PERMIT2 = A(0x22);
const cfg: LiveConfig = {
  mode: "live",
  apiUrl: "http://127.0.0.1:18702",
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:18701",
  fallbackRpcUrl: null,
  factory: contracts.factory,
  explorerUrl: null,
  faucetUrl: null,
  builder: BUILDER,
  walletConnectProjectId: null,
};
const usdgDomain = {
  name: "Mock USDC",
  version: "1",
  chainId: 31337,
  verifyingContract: contracts.usdg,
};
const DOMAIN_SEPARATOR = hashDomain({
  domain: { ...usdgDomain, chainId: 31337n },
  types: {
    EIP712Domain: [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
      { name: "verifyingContract", type: "address" },
    ],
  },
});

const BLOCK_TS = 1_795_639_000;
const HALT = 1_795_640_100;
const shown: Shown = {
  ticker: "NVDA",
  date: "2026-11-25",
  kind: "ABOVE",
  edges8: [19_000_000_000n],
  outcomes: 2,
  haltTs: HALT,
  openingWad: [500_000_000_000_000_000n, 500_000_000_000_000_000n],
};
const buyInput: BuyInput = {
  market: MARKET,
  shown,
  outcome: 1,
  shares: 100_000_000n,
  quotedTotal: 62_400_000n,
  slippageBps: 50,
  haltTs: HALT,
  relayAllowed: true,
};
const MAX_TOTAL = maxTotalFor(62_400_000n, 50);
const DEADLINE = deadlineFor(BLOCK_TS, HALT);

function buildFor(req: BuildRequest, mode: BuildResponse["mode"]): BuildResponse {
  const intent = {
    market: req.market,
    owner: req.owner,
    outcome: req.outcome,
    shares: req.shares,
    maxTotal: req.maxTotal as string,
    deadline: String(req.deadline),
    builder: req.builder as Address,
    salt: SALT,
  };
  const id = intentHash(intentFromApi(intent));
  let typedData: TypedDataJson | null = null;
  if (mode === "eip3009") {
    typedData = {
      domain: { ...usdgDomain },
      types: {
        ReceiveWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: intent.owner,
        to: intent.market,
        value: intent.maxTotal,
        validAfter: "0",
        validBefore: String(intent.deadline),
        nonce: id,
      },
    };
  } else if (mode === "permit2") {
    typedData = {
      domain: { name: "Permit2", chainId: 31337, verifyingContract: PERMIT2 },
      types: {
        PermitWitnessTransferFrom: [
          { name: "permitted", type: "TokenPermissions" },
          { name: "spender", type: "address" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
          { name: "witness", type: "ClosariTrade" },
        ],
        TokenPermissions: [
          { name: "token", type: "address" },
          { name: "amount", type: "uint256" },
        ],
        ClosariTrade: [
          { name: "market", type: "address" },
          { name: "owner", type: "address" },
          { name: "outcome", type: "uint8" },
          { name: "shares", type: "uint256" },
          { name: "maxTotal", type: "uint256" },
          { name: "deadline", type: "uint64" },
          { name: "builder", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
      },
      primaryType: "PermitWitnessTransferFrom",
      message: {
        permitted: { token: contracts.usdg, amount: intent.maxTotal },
        spender: intent.market,
        nonce: "5",
        deadline: String(intent.deadline),
        witness: { ...intent },
      },
    };
  }
  return {
    intentId: id,
    mode,
    intent,
    quote: {} as BuildResponse["quote"],
    typedData,
    witnessTypeString: mode === "permit2" ? WITNESS_TYPE_STRING : null,
    // The API's calldata: the site never sends it.
    direct: { to: intent.market, data: "0xdead", value: "0", gas: "1" },
    approve: null,
    fundsChecked: true,
    gasSource: "estimate",
  };
}

type Answer = unknown | ((address: Address, args: readonly unknown[]) => unknown);
type Opts = {
  answers?: Record<string, Answer>;
  isMarket?: boolean;
  /** What the chain says about the market, over what is shown; null: no answer. */
  settings?: Partial<MarketSettings> | null;
  build?: (req: BuildRequest) => Promise<BuildResponse>;
  relay?: () => Promise<{ relayId: number; txHash: Hex }>;
  receiptTo?: Address;
  receiptLogs?: unknown[];
  receiptFails?: boolean;
  receiptStatus?: "success" | "reverted";
  blockTs?: number[];
  code?: Hex;
  gate?: Partial<Gate>;
};

function tradeLog(o: { market?: Address; owner?: Address; isBuy?: boolean; shares?: bigint } = {}) {
  return {
    address: o.market ?? MARKET,
    topics: encodeEventTopics({
      abi: lMSRMarketAbi,
      eventName: "Trade",
      args: { owner: o.owner ?? ACCOUNT, outcome: 1, builder: BUILDER },
    }),
    data: encodeAbiParameters(
      [
        { type: "bool" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256[]" },
      ],
      [o.isBuy ?? true, o.shares ?? 100_000_000n, 60_000_000n, 2_400_000n, [1n, 2n]],
    ),
  };
}
function stakedLog(amount: bigint, o: { address?: Address; account?: Address } = {}) {
  return {
    address: o.address ?? contracts.staking,
    topics: encodeEventTopics({
      abi: clsrStakingAbi,
      eventName: "Staked",
      args: { account: o.account ?? ACCOUNT },
    }),
    data: encodeAbiParameters([{ type: "uint256" }], [amount]),
  };
}
type Write = { address: Address; functionName: string; args: readonly unknown[]; gas: bigint };

function harness(o: Opts = {}) {
  const log: string[] = [];
  const writes: Write[] = [];
  const signs: Record<string, unknown>[] = [];
  const builds: BuildRequest[] = [];
  const reads: { functionName: string; blockNumber?: bigint }[] = [];
  const answers: Record<string, Answer> = {
    quoteBuy: [60_000_000n, 2_400_000n],
    quoteSell: [50_000_000n, 1_000_000n],
    DOMAIN_SEPARATOR,
    PERMIT2,
    WITNESS_TYPE_STRING,
    allowance: 0n,
    authorizationState: true,
    ...o.answers,
  };
  const reader = {
    readContract: async (a: {
      address: Address;
      functionName: string;
      args?: readonly unknown[];
      blockNumber?: bigint;
    }) => {
      log.push(a.functionName);
      reads.push({ functionName: a.functionName, blockNumber: a.blockNumber });
      if (!(a.functionName in answers)) throw new Error(`no answer for ${a.functionName}`);
      const v = answers[a.functionName];
      return typeof v === "function" ? v(a.address, a.args ?? []) : v;
    },
    getCode: async () => {
      log.push("getCode");
      return o.code;
    },
    getBlock: async () => {
      log.push("getBlock");
      const n = log.filter((x) => x === "getBlock").length - 1;
      const ts = o.blockTs?.[Math.min(n, o.blockTs.length - 1)] ?? BLOCK_TS;
      return { number: 10n, timestamp: BigInt(ts) };
    },
    simulateContract: async () => {
      log.push("simulateContract");
      return { result: 0n, request: {} };
    },
    estimateContractGas: async () => {
      log.push("estimateContractGas");
      return 80_000n;
    },
    waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      log.push("waitForTransactionReceipt");
      if (o.receiptFails) throw new WaitForTransactionReceiptTimeoutError({ hash: hash });
      return {
        status: o.receiptStatus ?? "success",
        blockNumber: 9n,
        transactionHash: hash,
        to: o.receiptTo ?? (hash === RELAY_TX ? MARKET : writes.at(-1)?.address),
        logs: o.receiptLogs ?? (hash === RELAY_TX ? [tradeLog()] : []),
      };
    },
  } as unknown as PublicClient;
  const wallet = {
    chain: { id: 31337 },
    writeContract: async (a: Write) => {
      log.push(`write:${a.functionName}`);
      writes.push(a);
      return TX;
    },
    signTypedData: async (a: Record<string, unknown>) => {
      log.push("signTypedData");
      signs.push(a);
      return SIG;
    },
  } as unknown as WalletClient;
  const api = {
    build: async (req: BuildRequest) => {
      log.push("build");
      builds.push(req);
      const data = await (o.build ? o.build(req) : Promise.resolve(buildFor(req, "eip3009")));
      return { data, meta: {} };
    },
    relay: async (body: { intentId: Hex; signature: Hex }) => {
      log.push("relay");
      expect(body.signature).toBe(SIG);
      const data = await (o.relay ? o.relay() : Promise.resolve({ relayId: 1, txHash: RELAY_TX }));
      return { data, meta: {} };
    },
  } as unknown as ApiClient;
  const d: FlowDeps = {
    reader,
    wallet,
    account: ACCOUNT,
    gate: { check() {}, ask() {}, decided() {}, ...o.gate },
    api,
    contracts,
    cfg,
    isMarket: async (_m) => {
      log.push("isMarket");
      return o.isMarket ?? true;
    },
    settings: async (_m) => {
      if (o.settings === null) throw new Error("no answer");
      return { ...shown, ...o.settings };
    },
  };
  const steps: TxStep[] = [];
  const onStep = (s: TxStep) => steps.push({ ...s });
  return { d, log, writes, signs, builds, reads, steps, onStep };
}

/** A mined relay tx without this order's fill: RelayRefused so the UI can offer sendSignedBuy (B39). */
async function expectNotFilled(h: ReturnType<typeof harness>, stepText: string) {
  const err = await buy(h.d, buyInput, h.onStep).catch((e) => e);
  expect(err).toBeInstanceOf(RelayRefused);
  const r = err as RelayRefused;
  expect(r.code).toBe("NOT_FILLED");
  expect(r.txHash).toBe(RELAY_TX);
  expect(r.signed.signature).toBe(SIG);
  expect(h.steps.at(-1)).toMatchObject({
    status: "failed",
    label: "Relay the order",
    error: stepText,
  });
  expect(h.writes).toEqual([]);
}

const relayed = (code: string) => () => Promise.reject(new ApiError(code as never, 503, "x"));

describe("buy", () => {
  test("relay path with an eip3009 build", async () => {
    const h = harness();
    const r = await buy(h.d, buyInput, h.onStep);
    expect(r).toEqual({ path: "relay", hash: RELAY_TX });
    expect(h.log).toEqual([
      "isMarket",
      "getBlock",
      "quoteBuy",
      "getCode",
      "build",
      "DOMAIN_SEPARATOR",
      "PERMIT2",
      "WITNESS_TYPE_STRING",
      "signTypedData",
      "relay",
      "waitForTransactionReceipt",
      "authorizationState",
    ]);
    expect(h.reads.find((x) => x.functionName === "authorizationState")?.blockNumber).toBe(9n);
    expect(h.writes).toEqual([]);
    expect(h.reads.find((x) => x.functionName === "quoteBuy")?.blockNumber).toBe(10n);
    expect(h.builds[0]).toEqual({
      market: MARKET,
      owner: ACCOUNT,
      outcome: 1,
      side: "buy",
      shares: "100000000",
      maxTotal: MAX_TOTAL.toString(),
      deadline: Number(DEADLINE),
      builder: BUILDER,
      mode: "auto",
    });
    const sign = h.signs[0] as Record<string, unknown>;
    expect(sign.account).toBe(ACCOUNT);
    expect(sign.primaryType).toBe("ReceiveWithAuthorization");
    expect((sign.types as Record<string, unknown>).EIP712Domain).toBeUndefined();
    expect((sign.message as Record<string, unknown>).value).toBe(MAX_TOTAL);
    expect(h.steps[0]).toMatchObject({ status: "wallet", label: "Sign the order" });
    expect(h.steps.at(-1)).toMatchObject({ status: "confirmed", hash: RELAY_TX, block: 9 });
  });

  test("relay path with a permit2 build approves Permit2 first, exactly", async () => {
    const h = harness({ build: async (req) => buildFor(req, "permit2") });
    const r = await buy(h.d, buyInput, h.onStep);
    expect(r.path).toBe("relay");
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.usdg, "approve", [PERMIT2, MAX_TOTAL]],
    ]);
    expect(h.log.indexOf("write:approve")).toBeLessThan(h.log.indexOf("signTypedData"));
    expect((h.signs[0] as Record<string, unknown>).primaryType).toBe("PermitWitnessTransferFrom");
  });

  test.each([
    "RELAY_DISABLED",
    "RELAY_ACCOUNT_CAP",
    "RELAY_CONNECTION_CAP",
    "RELAY_ORDER_TOO_SMALL",
    "GEO_BLOCKED",
    "SIGNATURE_INVALID",
    "RELAY_OWNER_CONTRACT",
    "RELAY_GAS_LIMIT",
    "RELAY_FEE_CAP",
  ])(
    "%s from relay after signing throws RelayRefused and never sends a direct buy (B39)",
    async (code) => {
      const h = harness({ relay: relayed(code) });
      const err = await buy(h.d, buyInput, h.onStep).catch((e) => e);
      expect(err).toBeInstanceOf(RelayRefused);
      const r = err as RelayRefused;
      expect(r.code).toBe(code);
      expect(r.txHash).toBeNull();
      expect(r.signed.mode).toBe("eip3009");
      expect(r.signed.signature).toBe(SIG);
      expect(r.signed.deadline).toBe(DEADLINE);
      expect(r.signed.intent.maxTotal).toBe(MAX_TOTAL);
      expect(r.signed.intentId).toBe(intentHash(r.signed.intent));
      expect(h.writes).toEqual([]);
      expect(h.log.filter((x) => x.startsWith("write:"))).toEqual([]);
      expect(h.steps.at(-1)).toMatchObject({ status: "failed", label: "Relay the order" });
      expect(
        h.steps.find((x) => x.label === "Sign the order" && x.status === "confirmed"),
      ).toBeDefined();
    },
  );

  test("a relay timeout after signing is unknown, not failed", async () => {
    const h = harness({ relay: relayed("TIMEOUT") });
    const err = await buy(h.d, buyInput, h.onStep).catch((e) => e);
    expect(err).toBeInstanceOf(RelayRefused);
    expect(h.steps.at(-1)).toMatchObject({
      status: "unknown",
      error: UNKNOWN_TEXT,
      label: "Relay the order",
    });
    expect(h.writes).toEqual([]);
  });

  test("a relay refusal keeps the API's details", async () => {
    const details = { reason: "noCountry" };
    const h = harness({
      relay: () => Promise.reject(new ApiError("GEO_BLOCKED", 451, "", details)),
    });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({
      code: "GEO_BLOCKED",
      details,
    });
  });

  test("a receipt wait that fails after relay keeps the hash and is unknown", async () => {
    const h = harness({ receiptFails: true });
    const err = await buy(h.d, buyInput, h.onStep).catch((e) => e);
    expect(err).toBeInstanceOf(RelayRefused);
    expect((err as RelayRefused).code).toBe("UNCONFIRMED");
    expect((err as RelayRefused).txHash).toBe(RELAY_TX);
    expect(h.steps.at(-1)).toMatchObject({
      status: "unknown",
      hash: RELAY_TX,
      label: "Relay the order",
    });
    expect(h.writes).toEqual([]);
  });

  test("a relay receipt without this owner's Trade log is not shown as filled", async () => {
    for (const logs of [
      [],
      [tradeLog({ owner: A(0x55) })],
      [tradeLog({ market: A(0x56) })],
      [tradeLog({ isBuy: false })],
    ]) {
      const h = harness({ receiptLogs: logs });
      await expectNotFilled(h, "The relay's transaction does not show this order filled.");
    }
  });

  test("an EIP-3009 relay with an unused authorization is not shown as filled", async () => {
    const h = harness({ answers: { authorizationState: false } });
    await expectNotFilled(h, "The relay's transaction does not show this order filled.");
  });

  test("a reverted relay receipt throws RelayRefused NOT_FILLED", async () => {
    const h = harness({ receiptStatus: "reverted" });
    const err = await buy(h.d, buyInput, h.onStep).catch((e) => e);
    expect(err).toBeInstanceOf(RelayRefused);
    expect((err as RelayRefused).code).toBe("NOT_FILLED");
    expect(h.steps.at(-1)).toMatchObject({ status: "reverted", label: "Relay the order" });
    expect(h.writes).toEqual([]);
  });

  test("a build-time fallback re-reads chain time for the direct deadline", async () => {
    const h = harness({
      build: relayed("RELAY_DISABLED") as never,
      blockTs: [BLOCK_TS, BLOCK_TS + 30],
    });
    const r = await buy(h.d, buyInput, h.onStep);
    expect(r).toEqual({ path: "direct", hash: TX });
    // Quote, after the build round trip, and after the approval.
    expect(h.log.filter((x) => x === "getBlock")).toHaveLength(3);
    expect(h.builds[0]?.deadline).toBe(Number(DEADLINE));
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.usdg, "approve", [MARKET, MAX_TOTAL]],
      [MARKET, "buy", [1, 100_000_000n, MAX_TOTAL, deadlineFor(BLOCK_TS + 30, HALT), BUILDER]],
    ]);
    expect(h.writes[1]?.gas).toBe(180_000n);
  });

  test("the direct deadline is recomputed from chain time after an approval (M5)", async () => {
    const h = harness({ blockTs: [BLOCK_TS, BLOCK_TS + 50] });
    await buy(h.d, { ...buyInput, relayAllowed: false }, h.onStep);
    expect(h.log.indexOf("write:approve")).toBeLessThan(h.log.lastIndexOf("getBlock"));
    expect(h.writes.at(-1)?.args).toEqual([
      1,
      100_000_000n,
      MAX_TOTAL,
      deadlineFor(BLOCK_TS + 50, HALT),
      BUILDER,
    ]);
  });

  test("the recomputed direct deadline stays capped at haltTs - 1", async () => {
    const h = harness({ blockTs: [BLOCK_TS, HALT - 30] });
    await buy(h.d, { ...buyInput, relayAllowed: false }, h.onStep);
    expect(h.writes.at(-1)?.args[3]).toBe(BigInt(HALT - 1));
  });

  test("with enough allowance no approval is sent and chain time is read once", async () => {
    const h = harness({ answers: { allowance: MAX_TOTAL }, blockTs: [BLOCK_TS, BLOCK_TS + 50] });
    await buy(h.d, { ...buyInput, relayAllowed: false }, h.onStep);
    expect(h.log.filter((x) => x === "getBlock")).toHaveLength(1);
    expect(h.writes.map((w) => w.functionName)).toEqual(["buy"]);
    expect(h.writes[0]?.args[3]).toBe(DEADLINE);
  });

  test("a Permit2 approval before signing rebuilds the order with a fresh deadline (M5)", async () => {
    const h = harness({
      build: async (req) => buildFor(req, "permit2"),
      blockTs: [BLOCK_TS, BLOCK_TS + 40],
    });
    const r = await buy(h.d, buyInput, h.onStep);
    expect(r.path).toBe("relay");
    expect(h.builds.map((b) => [b.deadline, b.mode])).toEqual([
      [Number(DEADLINE), "auto"],
      [Number(deadlineFor(BLOCK_TS + 40, HALT)), "permit2"],
    ]);
    const signed = (h.signs[0] as { message: { deadline: bigint } }).message;
    expect(signed.deadline).toBe(deadlineFor(BLOCK_TS + 40, HALT));
    expect(h.log.indexOf("write:approve")).toBeLessThan(h.log.lastIndexOf("build"));
    expect(h.log.lastIndexOf("build")).toBeLessThan(h.log.indexOf("signTypedData"));
  });

  test("a Permit2 order with the allowance in place is signed as first built", async () => {
    const h = harness({
      build: async (req) => buildFor(req, "permit2"),
      answers: { allowance: MAX_TOTAL },
    });
    await buy(h.d, buyInput, h.onStep);
    expect(h.builds).toHaveLength(1);
    expect(h.writes).toEqual([]);
  });

  test("a Permit2 build when the market reports no PERMIT2 is refused before signing", async () => {
    const h = harness({
      build: async (req) => buildFor(req, "permit2"),
      answers: { PERMIT2: null },
    });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({ check: "typed.domain" });
    expect(h.log).not.toContain("signTypedData");
    expect(h.writes).toEqual([]);
  });

  test("a build whose deadline is past the requested one is refused (B39)", async () => {
    const h = harness({
      build: async (req) => buildFor({ ...req, deadline: (req.deadline as number) + 1 }, "eip3009"),
    });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({ check: "intent.deadline" });
    expect(h.log).not.toContain("signTypedData");
  });

  test.each([5, 501, 50.5, Number.NaN])("slippage %p is refused, never clamped", async (bps) => {
    const h = harness();
    await expect(buy(h.d, { ...buyInput, slippageBps: bps }, h.onStep)).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(h.log).toEqual([]);
  });

  test.each([
    "RELAY_DISABLED",
    "RELAY_ACCOUNT_CAP",
    "RELAY_CONNECTION_CAP",
    "RELAY_ORDER_TOO_SMALL",
    "RELAY_GLOBAL_CAP",
    "USDG_MODE_CHANGED",
    "RELAY_OWNER_CONTRACT",
    "RELAY_GAS_LIMIT",
    "RELAY_FEE_CAP",
  ])("%s from build falls back to direct", async (code) => {
    const h = harness({ build: relayed(code) as never });
    expect((await buy(h.d, buyInput, h.onStep)).path).toBe("direct");
    expect(h.log).not.toContain("signTypedData");
  });

  test.each([["0x6080"], [`0xef0100${"ab".repeat(20)}`]])(
    "an owner with code (%s) goes straight to direct: no build, no signature",
    async (code) => {
      const h = harness({ code: code as Hex });
      const r = await buy(h.d, buyInput, h.onStep);
      expect(r.path).toBe("direct");
      expect(h.log).toContain("getCode");
      expect(h.log).not.toContain("build");
      expect(h.log).not.toContain("signTypedData");
      expect(h.log).not.toContain("relay");
      expect(h.builds).toEqual([]);
      expect(h.signs).toEqual([]);
      expect(h.writes.at(-1)?.functionName).toBe("buy");
    },
  );

  test.each([[undefined], ["0x"]])(
    "an owner without code (%p) still tries the relay",
    async (code) => {
      const h = harness({ code: code as Hex | undefined });
      expect((await buy(h.d, buyInput, h.onStep)).path).toBe("relay");
      expect(h.log.indexOf("getCode")).toBeLessThan(h.log.indexOf("build"));
    },
  );

  test("relayAllowed false never reads the code", async () => {
    const h = harness({ code: "0x6080" });
    await buy(h.d, { ...buyInput, relayAllowed: false }, h.onStep);
    expect(h.log).not.toContain("getCode");
  });

  test("a direct build mode goes direct and never uses the API calldata", async () => {
    const h = harness({ build: async (req) => buildFor(req, "direct") });
    expect((await buy(h.d, buyInput, h.onStep)).path).toBe("direct");
    expect(h.log).not.toContain("signTypedData");
    expect(h.writes.at(-1)?.functionName).toBe("buy");
  });

  test("an on-chain quote above the bound throws quote.bound before build", async () => {
    const h = harness({ answers: { quoteBuy: [62_000_000n, 1_000_000n] } });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({ check: "quote.bound" });
    expect(h.log).not.toContain("build");
    expect(h.writes).toEqual([]);
  });

  test("an unknown market is refused before anything else", async () => {
    const h = harness({ isMarket: false });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({ check: "market.known" });
    expect(h.log).toEqual(["isMarket"]);
  });

  test("relayAllowed false never calls build", async () => {
    const h = harness();
    const r = await buy(h.d, { ...buyInput, relayAllowed: false }, h.onStep);
    expect(r.path).toBe("direct");
    expect(h.log).not.toContain("build");
  });

  test("GEO_BLOCKED from build is rethrown", async () => {
    const h = harness({ build: relayed("GEO_BLOCKED") as never });
    const p = buy(h.d, buyInput, h.onStep);
    await expect(p).rejects.toBeInstanceOf(ApiError);
    await expect(p).rejects.toMatchObject({ code: "GEO_BLOCKED" });
    expect(h.writes).toEqual([]);
  });

  test("a tampered build is refused and never signed or sent", async () => {
    const h = harness({
      build: async (req) => {
        const b = buildFor(req, "eip3009");
        b.intent.builder = A(0x666);
        return b;
      },
    });
    const p = buy(h.d, buyInput, h.onStep);
    await expect(p).rejects.toBeInstanceOf(GuardError);
    await expect(p).rejects.toMatchObject({ check: "intent.builder" });
    expect(h.log).not.toContain("signTypedData");
    expect(h.log).not.toContain("relay");
    expect(h.writes).toEqual([]);
  });

  test("a relay receipt to another contract throws RelayRefused NOT_FILLED", async () => {
    const h = harness({ receiptTo: A(0x777) });
    await expectNotFilled(h, "The transaction was not sent to this market.");
  });

  test("a cancelled signature is reported as cancelled", async () => {
    const h = harness();
    (h.d.wallet as unknown as { signTypedData: () => Promise<never> }).signTypedData = () =>
      Promise.reject({ code: 4001 });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({
      kind: "cancelled",
      message: "Cancelled in the wallet",
    });
    expect(h.steps.at(-1)?.status).toBe("cancelled");
    expect(h.log).not.toContain("relay");
  });
});

async function refusedOrder(mode: "eip3009" | "permit2"): Promise<RelayRefused> {
  const h = harness({
    relay: relayed("RELAY_DISABLED"),
    build: async (req) => buildFor(req, mode),
  });
  return (await buy(h.d, buyInput, h.onStep).catch((e) => e)) as RelayRefused;
}

describe("proveRelayFill (a relay order the API reports mined)", () => {
  test("proven when the receipt to the market holds the owner's Trade log and the nonce is used", async () => {
    const refused = await refusedOrder("eip3009");
    const h = harness();
    expect(await proveRelayFill(h.d, refused.signed, RELAY_TX, h.onStep)).toBe("proven");
    expect(h.log).toEqual(["waitForTransactionReceipt", "authorizationState"]);
    expect(h.writes).toEqual([]);
  });
  test("failed when the receipt lacks the fill, goes elsewhere, reverted, or the nonce is unused", async () => {
    const refused = await refusedOrder("eip3009");
    for (const o of [
      { receiptLogs: [tradeLog({ owner: MARKET2 })] },
      { receiptTo: MARKET2 },
      { receiptStatus: "reverted" as const },
      { answers: { authorizationState: false } },
      { receiptFails: true },
    ]) {
      const h = harness(o);
      expect(await proveRelayFill(h.d, refused.signed, RELAY_TX, h.onStep)).toBe("failed");
      expect(h.writes).toEqual([]);
    }
  });
});

describe("sendSignedBuy", () => {
  const tuple = {
    market: MARKET,
    owner: ACCOUNT,
    outcome: 1,
    shares: 100_000_000n,
    maxTotal: MAX_TOTAL,
    deadline: DEADLINE,
    builder: BUILDER,
    salt: SALT,
  };
  test("encodes buyWithAuthorization with the exact signed intent and split signature", async () => {
    const refused = await refusedOrder("eip3009");
    const h = harness();
    const hash = await sendSignedBuy(h.d, refused.signed, h.onStep);
    expect(hash).toBe(TX);
    const { r, s: sv } = parseSignature(SIG);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [MARKET, "buyWithAuthorization", [tuple, 0n, DEADLINE, 27, r, sv]],
    ]);
    expect(h.writes[0]?.gas).toBe(180_000n);
    expect(h.log.slice(0, 2)).toEqual(["isMarket", "getBlock"]);
    expect(h.log).toContain("simulateContract");
  });
  test("encodes buyWithPermit2 with the signed permit and signature", async () => {
    const refused = await refusedOrder("permit2");
    expect(refused.signed.mode).toBe("permit2");
    const h = harness();
    await sendSignedBuy(h.d, refused.signed, h.onStep);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [
        MARKET,
        "buyWithPermit2",
        [
          tuple,
          {
            permitted: { token: contracts.usdg, amount: MAX_TOTAL },
            nonce: 5n,
            deadline: DEADLINE,
          },
          SIG,
        ],
      ],
    ]);
  });
  test("an expired signed order is refused and never sent", async () => {
    const refused = await refusedOrder("eip3009");
    for (const ts of [Number(DEADLINE), Number(DEADLINE) + 1]) {
      const h = harness({ blockTs: [ts] });
      await expect(sendSignedBuy(h.d, refused.signed, h.onStep)).rejects.toMatchObject({
        check: "intent.deadline",
      });
      expect(h.writes).toEqual([]);
    }
  });
  test("an order signed by another account is refused", async () => {
    const refused = await refusedOrder("eip3009");
    const h = harness();
    const other = { ...refused.signed, intent: { ...refused.signed.intent, owner: A(0x57) } };
    await expect(sendSignedBuy(h.d, other, h.onStep)).rejects.toMatchObject({
      check: "intent.owner",
    });
    expect(h.log).toEqual([]);
    expect(h.writes).toEqual([]);
  });
  test("an unknown market is refused", async () => {
    const refused = await refusedOrder("eip3009");
    const h = harness({ isMarket: false });
    await expect(sendSignedBuy(h.d, refused.signed, h.onStep)).rejects.toMatchObject({
      check: "market.known",
    });
    expect(h.writes).toEqual([]);
  });
});

describe("the market on the screen is the market on the chain", () => {
  const sellInput = {
    market: MARKET,
    shown,
    outcome: 1,
    shares: 5n,
    quotedNet: 49_100_000n,
    slippageBps: 50,
    haltTs: HALT,
  };
  test("a difference: nothing is built, signed or sent, by relay, from the wallet or as a sale", async () => {
    for (const settings of [
      { ticker: "TSLA" },
      { edges8: [1n] },
      { date: "2026-11-24" },
      // Opening prices that the API made up would promise a wrong payout for a tie.
      { openingWad: [400_000_000_000_000_000n, 600_000_000_000_000_000n] },
    ]) {
      const h = harness({ settings });
      for (const run of [
        () => buy(h.d, buyInput, h.onStep),
        () => buy(h.d, { ...buyInput, relayAllowed: false }, h.onStep),
        () => sell(h.d, sellInput, h.onStep),
      ])
        await expect(run()).rejects.toMatchObject({ check: "market.shown" });
      expect(h.log).toEqual(["isMarket", "isMarket", "isMarket"]);
    }
  });
  test("no answer from the chain, or a token unknown here: no purchase, but a sale goes through", async () => {
    for (const settings of [null, { ticker: null }]) {
      const h = harness({ settings });
      for (const relayAllowed of [true, false])
        await expect(buy(h.d, { ...buyInput, relayAllowed }, h.onStep)).rejects.toMatchObject({
          check: "market.unread",
        });
      expect([h.builds, h.signs, h.writes]).toEqual([[], [], []]);
      expect(await sell(h.d, sellInput, h.onStep)).toBe(TX);
    }
  });
});

describe("before the wallet is asked", () => {
  const LONG = 45_000;
  /** The first `name` takes 45 seconds, as with a node that puts the read off. */
  function late(h: ReturnType<typeof harness>, name: "simulateContract" | "DOMAIN_SEPARATOR") {
    const start = Date.now();
    let isFirst = true;
    const { simulateContract, readContract } = h.d.reader;
    const wait = (is: boolean) => {
      if (is && isFirst) {
        isFirst = false;
        setSystemTime(start + LONG);
      }
    };
    h.d.reader.simulateContract = (async (c: never) => {
      wait(name === "simulateContract");
      return simulateContract(c);
    }) as never;
    h.d.reader.readContract = (async (c: { functionName: string }) => {
      wait(name === c.functionName);
      return readContract(c as never);
    }) as never;
    setSystemTime(start);
  }
  const at = [BLOCK_TS, BLOCK_TS + LONG / 1_000];
  const direct = { ...buyInput, relayAllowed: false };
  const sellInput = {
    ...{ market: MARKET, shown, outcome: 1, shares: 100_000_000n, haltTs: HALT },
    ...{ quotedNet: 49_000_000n, slippageBps: 50 },
  };
  /** The price of the second read. */
  const then = (first: [bigint, bigint], second: [bigint, bigint]) => {
    let n = 0;
    return () => (n++ === 0 ? first : second);
  };
  const cases = [
    {
      name: "a buy from the wallet",
      run: (h: ReturnType<typeof harness>) => buy(h.d, direct, h.onStep),
      slow: "simulateContract",
      quote: "quoteBuy",
      ok: [60_000_000n, 2_400_000n],
      past: [70_000_000n, 2_400_000n],
      deadline: (h: ReturnType<typeof harness>) => h.writes.at(-1)?.args[3],
    },
    {
      name: "a sale",
      run: (h: ReturnType<typeof harness>) => sell(h.d, sellInput, h.onStep),
      slow: "simulateContract",
      quote: "quoteSell",
      ok: [50_000_000n, 1_000_000n],
      past: [40_000_000n, 1_000_000n],
      deadline: (h: ReturnType<typeof harness>) => h.writes.at(-1)?.args[3],
    },
    {
      name: "an order through the relay",
      run: (h: ReturnType<typeof harness>) => buy(h.d, buyInput, h.onStep),
      slow: "DOMAIN_SEPARATOR",
      quote: "quoteBuy",
      ok: [60_000_000n, 2_400_000n],
      past: [70_000_000n, 2_400_000n],
      deadline: (h: ReturnType<typeof harness>) => BigInt(h.builds.at(-1)?.deadline ?? 0),
    },
  ] as const;
  for (const c of cases) {
    test(`${c.name} that waited long gets the deadline of now`, async () => {
      const h = harness({ answers: { allowance: MAX_TOTAL }, blockTs: at });
      try {
        late(h, c.slow);
        await c.run(h);
      } finally {
        setSystemTime();
      }
      expect(c.deadline(h)).toBe(deadlineFor(BLOCK_TS + LONG / 1_000, HALT));
      expect(h.reads.filter((x) => x.functionName === c.quote)).toHaveLength(2);
      expect(h.writes.length + h.signs.length).toBe(1);
    });
    test(`${c.name} that waited long, and the price is past the limit: the wallet is not asked`, async () => {
      const h = harness({
        answers: { allowance: MAX_TOTAL, [c.quote]: then([...c.ok], [...c.past]) },
        blockTs: at,
      });
      try {
        late(h, c.slow);
        await expect(c.run(h)).rejects.toMatchObject({ check: "quote.bound" });
      } finally {
        setSystemTime();
      }
      expect(h.writes).toEqual([]);
      expect(h.signs).toEqual([]);
    });
    test(`${c.name} that waited until trading ended: the wallet is not asked`, async () => {
      const h = harness({ answers: { allowance: MAX_TOTAL }, blockTs: [BLOCK_TS, HALT] });
      try {
        late(h, c.slow);
        await expect(c.run(h)).rejects.toMatchObject({ check: "intent.deadline" });
      } finally {
        setSystemTime();
      }
      expect([...h.writes, ...h.signs]).toEqual([]);
    });
  }

  for (const c of cases)
    test(`${c.name} that never gets ready in time: stopped after five more rounds, with a clear text`, async () => {
      const h = harness({ answers: { allowance: MAX_TOTAL } });
      const start = Date.now();
      let n = 0;
      // Every round's last read takes 11 seconds.
      const { readContract, simulateContract } = h.d.reader;
      const slow = () => setSystemTime(start + ++n * 11_000);
      if (c.slow === "simulateContract")
        h.d.reader.simulateContract = (async (x: never) => {
          slow();
          return simulateContract(x);
        }) as never;
      else
        h.d.reader.readContract = (async (x: { functionName: string }) => {
          if (x.functionName === c.quote || x.functionName === c.slow) slow();
          return readContract(x as never);
        }) as never;
      try {
        setSystemTime(start);
        await expect(c.run(h)).rejects.toMatchObject({ kind: "network", message: SLOW_TEXT });
      } finally {
        setSystemTime();
      }
      // The first round, five more, and for a call from the wallet the read that asks for a seventh.
      expect(h.reads.filter((x) => x.functionName === c.quote).length).toBeLessThanOrEqual(7);
      expect([...h.writes, ...h.signs]).toEqual([]);
    });

  test("every action passes the gate first: when it stops, nothing is sent or signed", async () => {
    const answers = {
      ...{ allowance: 0n, claimable: 1n, owedWithdrawal: 1n, DOMAIN_SEPARATOR },
      ...{ navInstant: 200_000_000n, totalSupply: 100_000_000n, limits: [0n, 0n, 25n] },
    };
    const all: ((h: ReturnType<typeof harness>) => Promise<unknown>)[] = [
      (h) => buy(h.d, buyInput, h.onStep),
      (h) => buy(h.d, direct, h.onStep),
      (h) => sell(h.d, sellInput, h.onStep),
      (h) => claim(h.d, [MARKET], h.onStep),
      (h) => claimBuilder(h.d, [MARKET], h.onStep),
      (h) => claimWithdrawal(h.d, h.onStep),
      (h) => requestWithdraw(h.d, 1n, h.onStep),
      (h) => withdrawInstant(h.d, 1_000_000n, null, 50, h.onStep),
      (h) => stake(h.d, 1n, h.onStep),
      (h) => unstake(h.d, 1n, h.onStep),
      (h) =>
        signApiKeyLink(
          { wallet: h.d.wallet, account: ACCOUNT, gate: h.d.gate, chainId: 31337 },
          SALT,
          1,
          h.onStep,
        ),
    ];
    for (const run of all) {
      const ask = () => {
        throw new Stopped("left");
      };
      const h = harness({ answers, gate: { ask } });
      await expect(run(h)).rejects.toBeInstanceOf(Stopped);
      expect([...h.writes, ...h.signs, ...h.steps]).toEqual([]);
    }
  });

  test("an approval is one request, the action another: stopped between them", async () => {
    let asks = 0;
    const ask = () => {
      asks += 1;
      if (asks > 1) throw new Stopped("left");
    };
    const h = harness({ gate: { ask } });
    await expect(buy(h.d, direct, h.onStep)).rejects.toBeInstanceOf(Stopped);
    expect(h.writes.map((w) => w.functionName)).toEqual(["approve"]);
  });
});

describe("sell", () => {
  test("refuses a market the factory does not know", async () => {
    const h = harness({ isMarket: false });
    await expect(
      sell(
        h.d,
        {
          market: MARKET,
          shown,
          outcome: 1,
          shares: 5n,
          quotedNet: 1n,
          slippageBps: 50,
          haltTs: HALT,
        },
        h.onStep,
      ),
    ).rejects.toMatchObject({ check: "market.known" });
    expect(h.log).toEqual(["isMarket"]);
  });
  test("re-quotes on chain and sends with minNet", async () => {
    const h = harness();
    const minNet = minNetFor(49_100_000n, 50);
    const hash = await sell(
      h.d,
      {
        market: MARKET,
        shown,
        outcome: 1,
        shares: 5n,
        quotedNet: 49_100_000n,
        slippageBps: 50,
        haltTs: HALT,
      },
      h.onStep,
    );
    expect(hash).toBe(TX);
    expect(h.writes.map((w) => [w.functionName, w.args])).toEqual([
      ["sell", [1, 5n, minNet, DEADLINE, BUILDER]],
    ]);
  });
  test("an on-chain net below minNet throws quote.bound", async () => {
    const h = harness({ answers: { quoteSell: [40_000_000n, 1_000_000n] } });
    await expect(
      sell(
        h.d,
        {
          market: MARKET,
          shown,
          outcome: 1,
          shares: 5n,
          quotedNet: 49_100_000n,
          slippageBps: 50,
          haltTs: HALT,
        },
        h.onStep,
      ),
    ).rejects.toMatchObject({ check: "quote.bound" });
    expect(h.writes).toEqual([]);
  });
});

describe("claim", () => {
  test("skips markets with nothing claimable on chain", async () => {
    const h = harness({
      answers: { claimable: (address: Address) => (address === MARKET ? 0n : 5n) },
    });
    const hashes = await claim(h.d, [MARKET, MARKET2], h.onStep);
    expect(hashes).toEqual([TX]);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [MARKET2, "claim", [ACCOUNT]],
    ]);
  });
  test("refuses a market the factory does not know", async () => {
    const h = harness({ isMarket: false, answers: { claimable: 5n } });
    await expect(claim(h.d, [MARKET], h.onStep)).rejects.toMatchObject({ check: "market.known" });
    expect(h.writes).toEqual([]);
  });
});

describe("pool", () => {
  const poolAnswers = {
    depositCap: 10_000_000_000n,
    MIN_REQUEST: 10_000_000n,
    depositor: A(0x7ea),
    navDeposit: 200_000_000n,
    navInstant: 200_000_000n,
    totalSupply: 100_000_000n,
    freeCash: 200_000_000n,
    queuedAssetsEstimate: 0n,
    EXIT_FEE_BPS_CAP: 100,
    MAX_RESERVED_BPS_CAP: 5_000,
    limits: [500, 2_000, 25],
    freezeFrom: 2n ** 64n - 1n,
    tradedLiveMarkets: 0n,
    owedWithdrawal: 0n,
    balanceOf: 1_000_000_000n,
  };
  const five = {
    assets: 5_000_000n,
    least: 5_000_000n,
    maxCostBps: 100,
    accepted: true,
  };
  // It gives 2.5 shares now: 99.9% of them, which is more than the 2.474382 that would be worth 99% of the money.
  const LEAST_SHARES = 2_497_500n;
  test("deposit reads the pool in one block, approves exactly and asks for 99.9% of the shares", async () => {
    const h = harness({ answers: poolAnswers });
    await deposit(h.d, five, h.onStep);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.usdg, "approve", [contracts.pool, 5_000_000n]],
      [contracts.pool, "deposit", [5_000_000n, ACCOUNT, LEAST_SHARES]],
    ]);
    for (const f of ["depositCap", "navDeposit", "freezeFrom", "totalSupply"])
      expect(h.reads.find((r) => r.functionName === f)?.blockNumber).toBe(10n);
  });
  test("deposit with enough allowance sends no approval", async () => {
    const h = harness({ answers: { ...poolAnswers, allowance: 5_000_000n } });
    await deposit(h.d, five, h.onStep);
    expect(h.writes.map((w) => w.functionName)).toEqual(["deposit"]);
  });
  test("deposit without the tick reads and sends nothing", async () => {
    const h = harness({ answers: poolAnswers });
    await expect(deposit(h.d, { ...five, accepted: false }, h.onStep)).rejects.toThrow(
      "tick the box",
    );
    expect([h.reads, h.writes]).toEqual([[], []]);
  });
  test("deposit stops before the approval when the pool has changed since the page was read", async () => {
    for (const [over, text] of [
      [{ depositCap: 0n }, "Deposits are closed."],
      [{ navDeposit: 9_996_000_000n }, "There is room for 4.00 USDC."],
      [{ navDeposit: 10_000_000_000n }, "reached its cap"],
      [{ freezeFrom: BigInt(BLOCK_TS), tradedLiveMarkets: 1n }, "Deposits are paused"],
      [{ balanceOf: 1_000_000n }, "Your wallet holds 1.00 USDC."],
    ] as const) {
      const h = harness({ answers: { ...poolAnswers, ...over } });
      await expect(deposit(h.d, five, h.onStep)).rejects.toThrow(text);
      expect(h.writes).toEqual([]);
    }
  });
  test("deposit reads the pool again after the approval: a push in between stops it", async () => {
    let approved = false;
    const h = harness({
      answers: {
        ...poolAnswers,
        allowance: () => {
          approved = true;
          return 0n;
        },
        navDeposit: () => (approved ? 210_000_000n : 200_000_000n),
      },
    });
    await expect(deposit(h.d, five, h.onStep)).rejects.toThrow("Open trades stretch");
    expect(h.writes.map((w) => w.functionName)).toEqual(["approve"]);
  });
  test("a quote older than two minutes is made anew before the wallet opens, a younger one is kept", async () => {
    for (const [waited, args] of [
      [QUOTE_MS, 1],
      [QUOTE_MS + 1, 2],
    ] as const) {
      const start = Date.now();
      let simulated = 0;
      let nav = 200_000_000n;
      const h = harness({
        answers: {
          ...poolAnswers,
          allowance: 5_000_000n,
          navInstant: () => nav,
          navDeposit: () => nav,
        },
      });
      const { simulateContract } = h.d.reader;
      h.d.reader.simulateContract = (async (c: never) => {
        simulated += 1;
        // Meanwhile the day was settled and the pool is worth more: fewer shares for the same money.
        if (simulated === 1) {
          setSystemTime(start + waited);
          nav = 220_000_000n;
        }
        return simulateContract(c);
      }) as never;
      try {
        setSystemTime(start);
        await deposit(h.d, five, h.onStep);
      } finally {
        setSystemTime();
      }
      expect(simulated).toBe(args);
      const sent = entryOf(five.assets, {
        navDeposit: args === 1 ? 200_000_000n : 220_000_000n,
        navInstant: args === 1 ? 200_000_000n : 220_000_000n,
        supply: 100_000_000n,
      });
      expect(h.writes.map((w) => w.args[2])).toEqual([sent.minShares]);
    }
  });
  test("deposit above 1% goes only as far as the cost that was confirmed", async () => {
    // 2% apart: 5 USDC are worth 4.90.
    const answers = { ...poolAnswers, navDeposit: 204_000_000n };
    const { costBps, worth } = entryOf(five.assets, {
      navDeposit: 204_000_000n,
      navInstant: 200_000_000n,
      supply: 100_000_000n,
    });
    expect(costBps).toBeGreaterThan(100);
    const send = async (maxCostBps: number) => {
      const h = harness({ answers });
      await deposit(h.d, { ...five, maxCostBps }, h.onStep);
      return h.writes.at(-1)?.args[2] as bigint;
    };
    await expect(send(100)).rejects.toThrow("has moved since you saw it");
    await expect(send(costBps - 1)).rejects.toThrow("has moved since you saw it");
    // The fewest shares are worth what was confirmed, to within 0.01% of the amount.
    const least = await send(costBps);
    const leastWorth = (least * 205_000_000n) / (100_000_000n + least);
    expect(worth - leastWorth).toBeLessThanOrEqual(500n);
  });

  test("withdrawInstant takes its least from the figure that was shown", async () => {
    const answers = { navInstant: 3_000_000n, totalSupply: 1_000_000n, limits: [4000, 6000, 30] };
    const h = harness({ answers });
    await withdrawInstant(h.d, 100_000n, 299_500n, 50, h.onStep);
    expect(h.writes[0]?.args[2]).toBe(minOut(299_500n, 50));
    // The chain now pays 299,100, more than 0.5% under what the page said.
    const low = harness({ answers });
    await expect(withdrawInstant(low.d, 100_000n, 301_000n, 50, low.onStep)).rejects.toThrow(
      "has moved since you saw it",
    );
    expect(low.writes).toEqual([]);
  });
  test("withdrawInstant computes minAssets like HousePool.withdrawInstant", async () => {
    const h = harness({
      answers: { navInstant: 3_000_000n, totalSupply: 1_000_000n, limits: [4000, 6000, 30] },
    });
    await withdrawInstant(h.d, 100_000n, null, 50, h.onStep);
    // gross = 300_000, fee = ceil(300_000 × 30 / 10_000) = 900, assets = 299_100
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.pool, "withdrawInstant", [100_000n, ACCOUNT, minOut(299_100n, 50)]],
    ]);
  });
  test("withdrawInstant rounds the exit fee up", async () => {
    const h = harness({
      answers: { navInstant: 1_000_001n, totalSupply: 1_000_000n, limits: [4000, 6000, 30] },
    });
    await withdrawInstant(h.d, 333n, null, 10, h.onStep);
    // gross = floor(333 × 1_000_001 / 1_000_000) = 333, fee = ceil(9.99) = 1, assets = 332
    expect(h.writes[0]?.args[2]).toBe(minOut(332n, 10));
  });
  test("withdrawInstant refuses out-of-range slippage", async () => {
    const h = harness({ answers: { navInstant: 2n, totalSupply: 1n, limits: [4000, 6000, 30] } });
    await expect(withdrawInstant(h.d, 1n, null, 1000, h.onStep)).rejects.toBeInstanceOf(RangeError);
    expect(h.writes).toEqual([]);
  });
  test("requestWithdraw sends requestWithdraw(shares, account)", async () => {
    const h = harness();
    expect(await requestWithdraw(h.d, 42n, h.onStep)).toBe(TX);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.pool, "requestWithdraw", [42n, ACCOUNT]],
    ]);
    expect(h.steps[0]?.label).toBe("Request withdrawal");
  });
  test("claimWithdrawal returns null when nothing is owed", async () => {
    const h = harness({ answers: { owedWithdrawal: 0n } });
    expect(await claimWithdrawal(h.d, h.onStep)).toBeNull();
    expect(h.writes).toEqual([]);
  });
  test("claimWithdrawal sends claimWithdrawal(account) when owed", async () => {
    const h = harness({ answers: { owedWithdrawal: 7n } });
    expect(await claimWithdrawal(h.d, h.onStep)).toBe(TX);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.pool, "claimWithdrawal", [ACCOUNT]],
    ]);
  });
});

describe("without a staking contract", () => {
  const without = (o: Opts = {}) => {
    const h = harness(o);
    h.d.contracts = { ...h.d.contracts, clsr: null };
    return h;
  };
  test("stake and unstake refuse before anything is read, signed or sent", async () => {
    for (const run of [stake, unstake]) {
      const h = without();
      await expect(run(h.d, 5n, h.onStep)).rejects.toThrow("Staking is not open yet.");
      expect([h.reads, h.writes, h.signs, h.steps]).toEqual([[], [], [], []]);
    }
  });
  test("an approval of USDC keeps its name", async () => {
    const h = without({ answers: { limits: [500, 2_000, 25] } });
    await ensureAllowance(h.d, contracts.usdg, contracts.pool, 5n, h.onStep);
    expect(h.steps[0]?.label).toBe("Approve USDC");
  });
});

describe("staking and builder", () => {
  test("stake approves CLSR exactly, then stakes", async () => {
    const h = harness();
    await stake(h.d, 500n, h.onStep);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.clsr, "approve", [contracts.staking, 500n]],
      [contracts.staking, "stake", [500n]],
    ]);
    expect(h.steps.find((s) => s.status === "wallet")?.label).toBe("Approve CLSR");
  });
  test("stake answers with the credited amount, below the typed one for a token that takes a cut", async () => {
    const h = harness({
      receiptLogs: [
        // Not this stake: another contract's event, and another account's.
        stakedLog(500n, { address: contracts.clsr }),
        stakedLog(400n, { account: BUILDER }),
        stakedLog(495n),
      ],
    });
    expect(await stake(h.d, 500n, h.onStep)).toBe(495n);
    expect(h.writes.at(-1)?.args).toEqual([500n]);
  });
  test("stake without its event answers null, never the typed amount", async () => {
    const h = harness({ receiptLogs: [stakedLog(400n, { account: BUILDER })] });
    expect(await stake(h.d, 500n, h.onStep)).toBeNull();
    expect(h.steps.at(-1)?.status).toBe("confirmed");
  });
  test("unstake sends unstake(amount) with no approval", async () => {
    const h = harness();
    expect(await unstake(h.d, 300n, h.onStep)).toBe(TX);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.staking, "unstake", [300n]],
    ]);
    expect(h.steps[0]?.label).toBe("Unstake");
  });
  test("claimBuilder sends claimBuilder(account, markets) to the router", async () => {
    const h = harness();
    await claimBuilder(h.d, [MARKET, MARKET2], h.onStep);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.router, "claimBuilder", [ACCOUNT, [MARKET, MARKET2]]],
    ]);
  });
});

describe("signApiKeyLink", () => {
  test("signs ClosariApiKey under the Closari API domain", async () => {
    const h = harness();
    const keyHash: Hex = `0x${"12".repeat(32)}`;
    const sig = await signApiKeyLink(
      { wallet: h.d.wallet, account: ACCOUNT, gate: h.d.gate, chainId: 31337 },
      keyHash,
      1_700_000_000,
      h.onStep,
    );
    expect(h.steps.map((s) => s.status)).toEqual(["wallet", "confirmed"]);
    expect(sig).toBe(SIG);
    expect(h.signs[0]).toEqual({
      account: ACCOUNT,
      domain: { name: "Closari API", version: "1", chainId: 31337 },
      types: {
        ClosariApiKey: [
          { name: "keyHash", type: "bytes32" },
          { name: "account", type: "address" },
          { name: "issuedAt", type: "uint64" },
        ],
      },
      primaryType: "ClosariApiKey",
      message: { keyHash, account: ACCOUNT, issuedAt: 1_700_000_000n },
    });
  });
});
