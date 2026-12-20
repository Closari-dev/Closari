import { describe, expect, test } from "bun:test";
import {
  type Address,
  getAddress,
  type Hex,
  hashDomain,
  type PublicClient,
  type WalletClient,
} from "viem";
import { type ApiClient, ApiError } from "../../src/live/api/client.ts";
import type { BuildRequest, BuildResponse, TypedDataJson } from "../../src/live/api/types.ts";
import type { Contracts } from "../../src/live/chain/discover.ts";
import type { LiveConfig } from "../../src/live/config.ts";
import {
  type BuyInput,
  buy,
  claim,
  claimBuilder,
  claimWithdrawal,
  deposit,
  type FlowDeps,
  sell,
  signApiKeyLink,
  stake,
  withdrawInstant,
} from "../../src/live/tx/flows.ts";
import { GuardError, intentFromApi, intentHash } from "../../src/live/tx/guard.ts";
import { deadlineFor, maxTotalFor, minNetFor, minOut } from "../../src/live/tx/order.ts";
import type { TxStep } from "../../src/live/tx/send.ts";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const ACCOUNT = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
const MARKET = A(0x111);
const MARKET2 = A(0x112);
const BUILDER = A(0x9);
const SALT: Hex = `0x${"01".repeat(32)}`;
const TX: Hex = `0x${"aa".repeat(32)}`;
const RELAY_TX: Hex = `0x${"bb".repeat(32)}`;
const SIG: Hex = `0x${"cc".repeat(65)}`;
const WITNESS_TYPE_STRING =
  "ClosariTrade witness)ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)TokenPermissions(address token,uint256 amount)";

const contracts: Contracts = {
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
  factory: contracts.factory,
  explorerUrl: null,
  builder: BUILDER,
  walletConnectProjectId: null,
};
const usdgDomain = {
  name: "Mock USDG",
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
const buyInput: BuyInput = {
  market: MARKET,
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
    deadline: req.deadline as number,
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
    block: 1,
    typedData,
    direct: null,
  };
}

type Answer = unknown | ((address: Address, args: readonly unknown[]) => unknown);
type Opts = {
  answers?: Record<string, Answer>;
  isMarket?: boolean;
  build?: (req: BuildRequest) => Promise<BuildResponse>;
  relay?: () => Promise<{ relayId: number; txHash: Hex }>;
  receiptTo?: Address;
};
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
    getBlock: async () => {
      log.push("getBlock");
      return { number: 10n, timestamp: BigInt(BLOCK_TS) };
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
      return {
        status: "success",
        blockNumber: 9n,
        transactionHash: hash,
        to: o.receiptTo ?? (hash === RELAY_TX ? MARKET : writes.at(-1)?.address),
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
    api,
    contracts,
    cfg,
    isMarket: async (_m) => {
      log.push("isMarket");
      return o.isMarket ?? true;
    },
  };
  const steps: TxStep[] = [];
  const onStep = (s: TxStep) => steps.push({ ...s });
  return { d, log, writes, signs, builds, reads, steps, onStep };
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
      "build",
      "DOMAIN_SEPARATOR",
      "PERMIT2",
      "WITNESS_TYPE_STRING",
      "signTypedData",
      "relay",
      "waitForTransactionReceipt",
    ]);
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

  test("RELAY_DISABLED from relay falls back to a direct buy with an exact approval", async () => {
    const h = harness({ relay: relayed("RELAY_DISABLED") });
    const r = await buy(h.d, buyInput, h.onStep);
    expect(r).toEqual({ path: "direct", hash: TX });
    const afterRelay = h.log.slice(h.log.indexOf("relay") + 1);
    expect(afterRelay.filter((x) => x === "allowance" || x.startsWith("write:"))).toEqual([
      "allowance",
      "write:approve",
      "write:buy",
    ]);
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.usdg, "approve", [MARKET, MAX_TOTAL]],
      [MARKET, "buy", [1, 100_000_000n, MAX_TOTAL, DEADLINE, BUILDER]],
    ]);
    expect(h.writes[1]?.gas).toBe(100_000n);
  });

  test.each(["RELAY_DISABLED", "RELAY_ACCOUNT_CAP", "RELAY_GLOBAL_CAP", "USDG_MODE_CHANGED"])(
    "%s from build falls back to direct",
    async (code) => {
      const h = harness({ build: relayed(code) as never });
      expect((await buy(h.d, buyInput, h.onStep)).path).toBe("direct");
      expect(h.log).not.toContain("signTypedData");
    },
  );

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

  test("a relay receipt to another contract fails", async () => {
    const h = harness({ receiptTo: A(0x777) });
    await expect(buy(h.d, buyInput, h.onStep)).rejects.toMatchObject({ kind: "revert" });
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

describe("sell", () => {
  test("re-quotes on chain and sends with minNet", async () => {
    const h = harness();
    const minNet = minNetFor(49_100_000n, 50);
    const hash = await sell(
      h.d,
      {
        market: MARKET,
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
  test("deposit computes minShares like HousePool._deposit and approves exactly", async () => {
    const h = harness({ answers: { navDeposit: 2_000_000n, totalSupply: 1_000_000n } });
    await deposit(h.d, 1_000_000n, 50, h.onStep);
    const expected = (1_000_000n * 1_000_000n) / 2_000_000n;
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.usdg, "approve", [contracts.pool, 1_000_000n]],
      [contracts.pool, "deposit", [1_000_000n, ACCOUNT, minOut(expected, 50)]],
    ]);
    expect(h.reads.find((r) => r.functionName === "navDeposit")?.blockNumber).toBe(10n);
    expect(h.reads.find((r) => r.functionName === "totalSupply")?.blockNumber).toBe(10n);
  });
  test("deposit with enough allowance sends no approve", async () => {
    const h = harness({
      answers: { navDeposit: 3_000_000n, totalSupply: 1_000_000n, allowance: 1_000_000n },
    });
    await deposit(h.d, 1_000_000n, 50, h.onStep);
    expect(h.writes.map((w) => w.functionName)).toEqual(["deposit"]);
    expect(h.writes[0]?.args[2]).toBe(minOut(333_333n, 50));
  });
  test("the first deposit loses DEAD_SHARES", async () => {
    const h = harness({ answers: { navDeposit: 0n, totalSupply: 0n, allowance: 10n ** 12n } });
    await deposit(h.d, 1_000_000n, 50, h.onStep);
    expect(h.writes[0]?.args[2]).toBe(minOut(999_000n, 50));
  });
  test("withdrawInstant computes minAssets like HousePool.withdrawInstant", async () => {
    const h = harness({
      answers: { navInstant: 3_000_000n, totalSupply: 1_000_000n, limits: [4000, 6000, 30] },
    });
    await withdrawInstant(h.d, 100_000n, 50, h.onStep);
    // gross = 300_000, fee = ceil(300_000 × 30 / 10_000) = 900, assets = 299_100
    expect(h.writes.map((w) => [w.address, w.functionName, w.args])).toEqual([
      [contracts.pool, "withdrawInstant", [100_000n, ACCOUNT, minOut(299_100n, 50)]],
    ]);
  });
  test("withdrawInstant rounds the exit fee up", async () => {
    const h = harness({
      answers: { navInstant: 1_000_001n, totalSupply: 1_000_000n, limits: [4000, 6000, 30] },
    });
    await withdrawInstant(h.d, 333n, 10, h.onStep);
    // gross = floor(333 × 1_000_001 / 1_000_000) = 333, fee = ceil(9.99) = 1, assets = 332
    expect(h.writes[0]?.args[2]).toBe(minOut(332n, 10));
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
      { wallet: h.d.wallet, account: ACCOUNT, chainId: 31337 },
      keyHash,
      1_700_000_000,
    );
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
