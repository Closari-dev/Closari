import { describe, expect, test } from "bun:test";
import { BASE, COIN } from "@closari/core/chain";
import { type Address, getAddress, type Hex, hashDomain, keccak256, toBytes } from "viem";
import type { BuildResponse, TradeIntent, TypedDataJson } from "../../src/live/api/types.ts";
import {
  checkBuild,
  checkQuoteBound,
  EXPECTED_WITNESS_TYPE_STRING,
  GuardError,
  type GuardFacts,
  intentFromApi,
  intentHash,
  type Order,
  TRADE_TYPEHASH,
  typedDataForSigning,
} from "../../src/live/tx/guard.ts";

// Pinned with Foundry:
//   cast keccak "ClosariTrade(address market,...,bytes32 salt)"
//   cast abi-encode "f(bytes32,address,address,uint8,uint256,uint256,uint64,address,bytes32)" ... | cast keccak
const PINNED_TYPEHASH = "0xe56d219fa13be12b469cb42b7ea952187f5db92d53ba850570eefd44b7985842";
const PINNED_INTENT_HASH = "0x3a0c9194468abfe0ecc3f5783785e1b79089fd7840c0213f9d1e543e016dfd70";

// Copied from contracts/src/LMSRMarket.sol.
const WITNESS_TYPE_STRING =
  "ClosariTrade witness)ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)TokenPermissions(address token,uint256 amount)";

const A = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const MARKET = getAddress("0x1111111111111111111111111111111111111111");
const OWNER = getAddress("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
const ZERO = getAddress("0x0000000000000000000000000000000000000000");
const SALT: Hex = `0x${"01".repeat(32)}`;
const USDG = A(0x6);
const PERMIT2 = A(0x22);
const HALT = 1795640100;

const apiIntent: TradeIntent = {
  market: MARKET,
  owner: OWNER,
  outcome: 1,
  shares: "100000000",
  maxTotal: "62720000",
  deadline: "1795640000",
  builder: ZERO,
  salt: SALT,
};

const order: Order = {
  market: MARKET,
  owner: OWNER,
  outcome: 1,
  shares: 100_000_000n,
  maxTotal: 62_720_000n,
  deadline: 1_795_640_000n,
  haltTs: HALT,
  builder: ZERO,
};

const usdgDomain = { name: "Mock USDG", version: "1", chainId: 31337, verifyingContract: USDG };
const usdgDomainSeparator = hashDomain({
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

const facts: GuardFacts = {
  chainId: 31337,
  usdg: USDG,
  usdgDomainSeparator,
  permit2: PERMIT2,
  witnessTypeString: WITNESS_TYPE_STRING,
  isMarket: true,
};

const EIP712_DOMAIN = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
];

function eip3009Build(): BuildResponse {
  return {
    intentId: PINNED_INTENT_HASH,
    mode: "eip3009",
    intent: { ...apiIntent },
    quote: {} as BuildResponse["quote"],
    typedData: {
      domain: { ...usdgDomain },
      types: {
        EIP712Domain: EIP712_DOMAIN,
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
        from: OWNER,
        to: MARKET,
        value: "62720000",
        validAfter: "0",
        validBefore: "1795640000",
        nonce: PINNED_INTENT_HASH,
      },
    },
    witnessTypeString: null,
    direct: { to: MARKET, data: "0xdead", value: "0", gas: "1" },
    approve: null,
    fundsChecked: true,
    gasSource: "estimate",
  };
}

function permit2Build(): BuildResponse {
  return {
    intentId: PINNED_INTENT_HASH,
    mode: "permit2",
    intent: { ...apiIntent },
    quote: {} as BuildResponse["quote"],
    typedData: {
      domain: { name: "Permit2", chainId: 31337, verifyingContract: PERMIT2 },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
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
        permitted: { token: USDG, amount: "62720000" },
        spender: MARKET,
        nonce: "77",
        deadline: "1795640000",
        witness: { ...apiIntent },
      },
    },
    witnessTypeString: WITNESS_TYPE_STRING,
    direct: { to: MARKET, data: "0xdead", value: "0", gas: "1" },
    approve: null,
    fundsChecked: true,
    gasSource: "estimate",
  };
}

type Mut = (b: BuildResponse) => void;
const td = (b: BuildResponse) => b.typedData as TypedDataJson;
const msg = (b: BuildResponse) => td(b).message as Record<string, unknown>;
const field = (b: BuildResponse, type: string, i: number) =>
  (td(b).types[type] as { name: string; type: string }[])[i] as { name: string; type: string };

function expectCheck(b: BuildResponse, f: GuardFacts, check: string, o: Order = order) {
  try {
    checkBuild(o, b, f);
  } catch (e) {
    expect(e).toBeInstanceOf(GuardError);
    expect((e as GuardError).check).toBe(check);
    return;
  }
  throw new Error(`expected GuardError ${check}`);
}

describe("intent hash", () => {
  test("TRADE_TYPEHASH matches cast and the contract string", () => {
    expect(TRADE_TYPEHASH).toBe(PINNED_TYPEHASH);
    expect(TRADE_TYPEHASH).toBe(
      keccak256(
        toBytes(
          "ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)",
        ),
      ),
    );
  });
  test("intentHash matches the cast vector", () => {
    const i = intentFromApi(apiIntent);
    expect(i.shares).toBe(100_000_000n);
    expect(i.maxTotal).toBe(62_720_000n);
    expect(i.deadline).toBe(1_795_640_000n);
    expect(intentHash(i)).toBe(PINNED_INTENT_HASH);
  });
});

describe("checkBuild: EIP-3009", () => {
  test("a good build passes", () => {
    expect(() => checkBuild(order, eip3009Build(), facts)).not.toThrow();
  });
  test("returns the checked typed data in signing form", () => {
    const b = eip3009Build();
    const s = checkBuild(order, b, facts);
    expect(s).toEqual(typedDataForSigning(td(b)));
    expect(s?.message.value).toBe(62_720_000n);
  });
  test("a deadline past the requested deadline fails intent.deadline (B39)", () => {
    const b = eip3009Build();
    b.intent.deadline = "1795640001"; // still before haltTs
    expectCheck(b, facts, "intent.deadline");
  });
  test("a deadline past haltTs fails intent.deadline even with a later requested deadline", () => {
    const b = eip3009Build();
    b.intent.deadline = String(HALT + 1);
    expectCheck(b, facts, "intent.deadline", { ...order, deadline: BigInt(HALT + 50) });
  });
  test("isMarket false gives market.known", () => {
    expectCheck(eip3009Build(), { ...facts, isMarket: false }, "market.known");
  });

  const cases: [string, string, Mut][] = [
    [
      "market",
      "intent.market",
      (b) => {
        b.intent.market = A(0x99);
      },
    ],
    [
      "owner",
      "intent.owner",
      (b) => {
        b.intent.owner = A(0x98);
      },
    ],
    [
      "outcome",
      "intent.outcome",
      (b) => {
        b.intent.outcome = 0;
      },
    ],
    [
      "shares",
      "intent.shares",
      (b) => {
        b.intent.shares = "100000001";
      },
    ],
    [
      "maxTotal + 1",
      "intent.maxTotal",
      (b) => {
        b.intent.maxTotal = "62720001";
      },
    ],
    [
      "deadline = haltTs + 1",
      "intent.deadline",
      (b) => {
        b.intent.deadline = String(HALT + 1);
      },
    ],
    [
      "builder",
      "intent.builder",
      (b) => {
        b.intent.builder = A(0x97);
      },
    ],
    [
      "intentId",
      "intentId",
      (b) => {
        b.intentId = `0x${"ab".repeat(32)}`;
      },
    ],
    [
      "typedData null",
      "typed.present",
      (b) => {
        b.typedData = null;
      },
    ],
    [
      "primaryType",
      "typed.primaryType",
      (b) => {
        td(b).primaryType = "TransferWithAuthorization";
      },
    ],
    [
      "struct fields",
      "typed.types",
      (b) => {
        field(b, "ReceiveWithAuthorization", 2).type = "uint128";
      },
    ],
    [
      "extra type",
      "typed.types",
      (b) => {
        td(b).types.Extra = [{ name: "x", type: "uint256" }];
      },
    ],
    [
      "domain version 2",
      "typed.domain",
      (b) => {
        td(b).domain.version = "2";
      },
    ],
    [
      "domain chainId",
      "typed.domain",
      (b) => {
        td(b).domain.chainId = 1;
      },
    ],
    [
      "domain verifyingContract",
      "typed.domain",
      (b) => {
        td(b).domain.verifyingContract = A(7);
      },
    ],
    [
      "from",
      "typed.from",
      (b) => {
        msg(b).from = A(0x96);
      },
    ],
    [
      "to",
      "typed.to",
      (b) => {
        msg(b).to = A(0x95);
      },
    ],
    [
      "value",
      "typed.value",
      (b) => {
        msg(b).value = "62720001";
      },
    ],
    [
      "validAfter = 1",
      "typed.validAfter",
      (b) => {
        msg(b).validAfter = "1";
      },
    ],
    [
      "validBefore",
      "typed.validBefore",
      (b) => {
        msg(b).validBefore = "1795640001";
      },
    ],
    [
      "nonce",
      "typed.nonce",
      (b) => {
        msg(b).nonce = `0x${"cd".repeat(32)}`;
      },
    ],
  ];
  test.each(cases)("%s fails %s", (_n, check, mut) => {
    const b = eip3009Build();
    mut(b);
    expectCheck(b, facts, check);
  });
  test("a lower maxTotal and an earlier deadline pass when everything else agrees", () => {
    const b = eip3009Build();
    b.intent.maxTotal = "62000000";
    b.intent.deadline = "1795639000";
    const h = intentHash(intentFromApi(b.intent));
    b.intentId = h;
    Object.assign(msg(b), { value: "62000000", validBefore: "1795639000", nonce: h });
    expect(() => checkBuild(order, b, facts)).not.toThrow();
  });
  test("a domain hash that matches but names another chain fails typed.domain", () => {
    expectCheck(eip3009Build(), { ...facts, chainId: 1 }, "typed.domain");
  });
  test("a domain hash that matches but names another USDC fails typed.domain", () => {
    expectCheck(eip3009Build(), { ...facts, usdg: A(0x44) }, "typed.domain");
  });
  test("USDC on Base: its real domain passes, and another version of it does not", () => {
    const onBase = (version: string) => {
      const b = eip3009Build();
      td(b).domain = {
        name: COIN.eip712.name,
        version,
        chainId: BASE.id,
        verifyingContract: COIN.address,
      };
      return b;
    };
    const base: GuardFacts = {
      ...facts,
      chainId: BASE.id,
      usdg: COIN.address,
      usdgDomainSeparator: COIN.domainSeparator,
    };
    expect(() => checkBuild(order, onBase(COIN.eip712.version), base)).not.toThrow();
    expectCheck(onBase("1"), base, "typed.domain");
  });
  test("a malformed intent fails intent.shape", () => {
    const b = eip3009Build();
    b.intent.shares = "1e8";
    expectCheck(b, facts, "intent.shape");
  });
  test("a non-numeric uint in the typed data fails typed.shape", () => {
    const b = eip3009Build();
    msg(b).value = true;
    expectCheck(b, facts, "typed.shape");
  });
  test("an unknown mode fails mode", () => {
    const b = eip3009Build();
    (b as { mode: string }).mode = "permit3";
    expectCheck(b, facts, "mode");
  });
  test("addresses compare without case", () => {
    const b = eip3009Build();
    b.intent.owner = OWNER.toLowerCase() as Address;
    msg(b).to = MARKET.toLowerCase();
    expect(() => checkBuild(order, b, facts)).not.toThrow();
  });
});

describe("checkBuild: Permit2", () => {
  test("a good build passes", () => {
    expect(() => checkBuild(order, permit2Build(), facts)).not.toThrow();
  });
  test("a null permit2 address fails typed.domain", () => {
    expectCheck(permit2Build(), { ...facts, permit2: null }, "typed.domain");
  });
  test("the expected type string is LMSRMarket.WITNESS_TYPE_STRING", () => {
    expect(EXPECTED_WITNESS_TYPE_STRING).toBe(WITNESS_TYPE_STRING);
  });
  test("a crafted ClosariTrade whose rendering hides inside the type string fails typed.witnessType", () => {
    // One field name carrying ")" renders to a substring of WITNESS_TYPE_STRING while the struct
    // signed is not ClosariTrade: the fields are compared with the constant list, not the string.
    const b = permit2Build();
    td(b).types.ClosariTrade = [
      {
        type: "address",
        name: "market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)TokenPermissions(address token",
      },
      { type: "uint256", name: "amount" },
    ];
    expectCheck(b, facts, "typed.witnessType");
  });
  test("a market type string other than ClosariTrade's fails typed.witnessType", () => {
    expectCheck(
      permit2Build(),
      { ...facts, witnessTypeString: `${WITNESS_TYPE_STRING}Extra(uint256 x)` },
      "typed.witnessType",
    );
  });
  test("a null witness type string fails typed.witnessType", () => {
    expectCheck(permit2Build(), { ...facts, witnessTypeString: null }, "typed.witnessType");
  });
  test("an extra domain key fails typed.domain", () => {
    const b = permit2Build();
    td(b).domain.version = "1";
    expectCheck(b, facts, "typed.domain");
  });
  test("a witness of another type name fails typed.types", () => {
    const b = permit2Build();
    td(b).types.Other = td(b).types.ClosariTrade as { name: string; type: string }[];
    expectCheck(b, facts, "typed.types");
  });
  test("typedData null fails typed.present", () => {
    const b = permit2Build();
    b.typedData = null;
    expectCheck(b, facts, "typed.present");
  });

  const permitted = (b: BuildResponse) => msg(b).permitted as Record<string, unknown>;
  const witness = (b: BuildResponse) => msg(b).witness as Record<string, unknown>;
  const cases: [string, string, Mut][] = [
    [
      "primaryType",
      "typed.primaryType",
      (b) => {
        td(b).primaryType = "PermitTransferFrom";
      },
    ],
    [
      "struct fields",
      "typed.types",
      (b) => {
        field(b, "TokenPermissions", 1).type = "uint128";
      },
    ],
    [
      "domain name",
      "typed.domain",
      (b) => {
        td(b).domain.name = "Permit3";
      },
    ],
    [
      "domain chainId",
      "typed.domain",
      (b) => {
        td(b).domain.chainId = 1;
      },
    ],
    [
      "domain verifyingContract",
      "typed.domain",
      (b) => {
        td(b).domain.verifyingContract = A(7);
      },
    ],
    [
      "token",
      "typed.token",
      (b) => {
        permitted(b).token = A(0x55);
      },
    ],
    [
      "amount",
      "typed.amount",
      (b) => {
        permitted(b).amount = "62720001";
      },
    ],
    [
      "spender",
      "typed.spender",
      (b) => {
        msg(b).spender = A(0x54);
      },
    ],
    [
      "deadline",
      "typed.deadline",
      (b) => {
        msg(b).deadline = "1795640001";
      },
    ],
    [
      "witness shares",
      "typed.witness",
      (b) => {
        witness(b).shares = "1";
      },
    ],
    [
      "witness salt",
      "typed.witness",
      (b) => {
        witness(b).salt = `0x${"02".repeat(32)}`;
      },
    ],
    [
      "witness type renamed field",
      "typed.witnessType",
      (b) => {
        field(b, "ClosariTrade", 3).name = "sharez";
      },
    ],
  ];
  test.each(cases)("%s fails %s", (_n, check, mut) => {
    const b = permit2Build();
    mut(b);
    expectCheck(b, facts, check);
  });
});

describe("checkBuild: direct", () => {
  test("direct mode checks only the intent", () => {
    const b = eip3009Build();
    b.mode = "direct";
    b.typedData = null;
    expect(checkBuild(order, b, facts)).toBeNull();
    b.intent.maxTotal = "62720001";
    expectCheck(b, facts, "intent.maxTotal");
  });
});

describe("checkQuoteBound", () => {
  test("buy: on-chain total above the bound throws quote.bound", () => {
    expect(() => checkQuoteBound("buy", 101n, 100n)).toThrow(GuardError);
    try {
      checkQuoteBound("buy", 101n, 100n);
    } catch (e) {
      expect((e as GuardError).check).toBe("quote.bound");
    }
    expect(() => checkQuoteBound("buy", 100n, 100n)).not.toThrow();
  });
  test("sell: on-chain net below the bound throws", () => {
    expect(() => checkQuoteBound("sell", 99n, 100n)).toThrow(GuardError);
    expect(() => checkQuoteBound("sell", 100n, 100n)).not.toThrow();
  });
});

describe("typedDataForSigning", () => {
  test("drops EIP712Domain and converts nested uint fields to bigint", () => {
    const s = typedDataForSigning(td(permit2Build()));
    expect(s.types.EIP712Domain).toBeUndefined();
    expect(s.primaryType).toBe("PermitWitnessTransferFrom");
    expect(s.domain).toEqual({ name: "Permit2", chainId: 31337, verifyingContract: PERMIT2 });
    const m = s.message as {
      permitted: { token: string; amount: unknown };
      nonce: unknown;
      deadline: unknown;
      witness: Record<string, unknown>;
    };
    expect(m.permitted.amount).toBe(62_720_000n);
    expect(m.permitted.token).toBe(USDG);
    expect(m.nonce).toBe(77n);
    expect(m.deadline).toBe(1_795_640_000n);
    expect(m.witness.outcome).toBe(1n);
    expect(m.witness.shares).toBe(100_000_000n);
    expect(m.witness.deadline).toBe(1_795_640_000n);
    expect(m.witness.salt).toBe(SALT);
  });
  test("converts number values and string chainId", () => {
    const t = td(eip3009Build());
    t.domain.chainId = "31337";
    (t.message as Record<string, unknown>).validAfter = 0;
    const s = typedDataForSigning(t);
    expect(s.domain.chainId).toBe(31337);
    expect(s.message.validAfter).toBe(0n);
    expect(s.message.value).toBe(62_720_000n);
  });
  test("rejects non-numeric uint values", () => {
    const t = td(eip3009Build());
    (t.message as Record<string, unknown>).value = true;
    expect(() => typedDataForSigning(t)).toThrow();
  });
});
