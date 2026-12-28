import {
  type Address,
  encodeAbiParameters,
  getTypesForEIP712Domain,
  type Hex,
  hashDomain,
  keccak256,
  type TypedDataDomain,
  type TypedDataParameter,
  toBytes,
} from "viem";

// An order that the API built is compared with the order that was asked for, before anybody signs it (spec B7, §6.4): by the
// site before it opens the wallet, and by the MCP server before it hands the order to an agent. Each failed check throws a
// GuardError that names it.

/** The API's JSON: integers as decimal strings. */
export type TradeIntent = {
  market: Address;
  owner: Address;
  outcome: number;
  shares: string;
  maxTotal: string;
  deadline: string;
  builder: Address;
  salt: Hex;
};
export type TypedDataJson = {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};
/** What a built order is checked by. */
export type BuildResponse = {
  intentId: Hex;
  mode: "eip3009" | "permit2" | "direct";
  intent: TradeIntent;
  typedData: TypedDataJson | null;
};

export const TRADE_TYPEHASH: Hex = keccak256(
  toBytes(
    "ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)",
  ),
);

export type Intent = {
  market: Address;
  owner: Address;
  outcome: number;
  shares: bigint;
  maxTotal: bigint;
  deadline: bigint;
  builder: Address;
  salt: Hex;
};

export type Order = {
  market: Address;
  owner: Address;
  outcome: number;
  shares: bigint;
  maxTotal: bigint;
  /** The deadline the site asked the API for (latest block time + 120 s, before haltTs). */
  deadline: bigint;
  haltTs: number;
  builder: Address;
};

export type GuardFacts = {
  chainId: number;
  usdg: Address;
  usdgDomainSeparator: Hex;
  permit2: Address | null;
  witnessTypeString: string | null;
  isMarket: boolean;
};

export class GuardError extends Error {
  constructor(
    readonly check: string,
    message: string,
  ) {
    super(message);
    this.name = "GuardError";
  }
}

type Field = { name: string; type: string };
export type Signable = {
  domain: TypedDataDomain;
  types: Record<string, TypedDataParameter[]>;
  primaryType: string;
  message: Record<string, unknown>;
};

const INTENT_PARAMS = [
  { type: "bytes32" },
  { type: "address" },
  { type: "address" },
  { type: "uint8" },
  { type: "uint256" },
  { type: "uint256" },
  { type: "uint64" },
  { type: "address" },
  { type: "bytes32" },
] as const;

const RECEIVE_WITH_AUTHORIZATION: Field[] = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
];
const PERMIT_WITNESS_TRANSFER_FROM: Field[] = [
  { name: "permitted", type: "TokenPermissions" },
  { name: "spender", type: "address" },
  { name: "nonce", type: "uint256" },
  { name: "deadline", type: "uint256" },
  { name: "witness", type: "ClosariTrade" },
];
const TOKEN_PERMISSIONS: Field[] = [
  { name: "token", type: "address" },
  { name: "amount", type: "uint256" },
];
/** LMSRMarket's ClosariTrade, field by field (TRADE_TYPEHASH's type). */
const CLOSARI_TRADE: Field[] = [
  { name: "market", type: "address" },
  { name: "owner", type: "address" },
  { name: "outcome", type: "uint8" },
  { name: "shares", type: "uint256" },
  { name: "maxTotal", type: "uint256" },
  { name: "deadline", type: "uint64" },
  { name: "builder", type: "address" },
  { name: "salt", type: "bytes32" },
];
const render = (name: string, fields: Field[]) =>
  `${name}(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`;
/** LMSRMarket.WITNESS_TYPE_STRING as the constants above render it (Permit2's witness type string). */
export const EXPECTED_WITNESS_TYPE_STRING = `ClosariTrade witness)${render("ClosariTrade", CLOSARI_TRADE)}${render("TokenPermissions", TOKEN_PERMISSIONS)}`;

export function intentFromApi(i: TradeIntent): Intent {
  return {
    market: i.market,
    owner: i.owner,
    outcome: i.outcome,
    shares: BigInt(i.shares),
    maxTotal: BigInt(i.maxTotal),
    deadline: BigInt(i.deadline),
    builder: i.builder,
    salt: i.salt,
  };
}

/** LMSRMarket._intentHash: keccak256(abi.encode(TRADE_TYPEHASH, ...fields)). */
export function intentHash(i: Intent): Hex {
  return keccak256(
    encodeAbiParameters(INTENT_PARAMS, [
      TRADE_TYPEHASH,
      i.market,
      i.owner,
      i.outcome,
      i.shares,
      i.maxTotal,
      i.deadline,
      i.builder,
      i.salt,
    ]),
  );
}

const INT_TYPE = /^u?int(\d+)?$/;
const ARRAY_TYPE = /^(.+)\[(\d*)\]$/;

function toBig(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  throw new TypeError("not an integer");
}

function convert(types: Record<string, Field[]>, type: string, value: unknown): unknown {
  const arr = ARRAY_TYPE.exec(type);
  if (arr) {
    if (!Array.isArray(value)) throw new TypeError("not an array");
    return value.map((v) => convert(types, arr[1] as string, v));
  }
  const struct = types[type];
  if (struct) {
    if (typeof value !== "object" || value === null) throw new TypeError("not a struct");
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) {
      const f = struct.find((x) => x.name === k);
      out[k] = f ? convert(types, f.type, v) : v;
    }
    return out;
  }
  if (INT_TYPE.test(type)) return toBig(value);
  return value;
}

function convertDomain(d: Record<string, unknown>): TypedDataDomain {
  const out: TypedDataDomain = {};
  if (d.name !== undefined) out.name = String(d.name);
  if (d.version !== undefined) out.version = String(d.version);
  if (d.chainId !== undefined) out.chainId = Number(toBig(d.chainId));
  if (d.verifyingContract !== undefined) out.verifyingContract = d.verifyingContract as Address;
  if (d.salt !== undefined) out.salt = d.salt as Hex;
  return out;
}

/** Drops EIP712Domain and turns uint/int fields (nested structs and arrays included) into bigint. */
export function typedDataForSigning(t: TypedDataJson): Signable {
  const types: Record<string, Field[]> = {};
  for (const [k, v] of Object.entries(t.types)) {
    if (k !== "EIP712Domain") types[k] = v.map((f) => ({ name: f.name, type: f.type }));
  }
  const message = convert(types, t.primaryType, t.message) as Record<string, unknown>;
  return {
    domain: convertDomain(t.domain),
    types: types as Record<string, TypedDataParameter[]>,
    primaryType: t.primaryType,
    message,
  };
}

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : null);
const sameAddr = (a: unknown, b: unknown) => lower(a) !== null && lower(a) === lower(b);
function sameBig(a: unknown, b: bigint): boolean {
  try {
    return toBig(a) === b;
  } catch {
    return false;
  }
}
const sameFields = (a: Field[] | undefined, b: Field[]) =>
  a !== undefined &&
  a.length === b.length &&
  a.every((f, i) => f.name === b[i]?.name && f.type === b[i]?.type);

function refuse(check: string): never {
  throw new GuardError(check, `Refused: the order from the API failed the ${check} check.`);
}
function need(ok: boolean, check: string): void {
  if (!ok) refuse(check);
}

function onlyTypes(types: Record<string, Field[]>, names: string[]): boolean {
  const keys = Object.keys(types);
  return keys.length === names.length && names.every((n) => keys.includes(n));
}

function checkEip3009(s: Signable, intent: Intent, id: Hex, facts: GuardFacts): void {
  const types = s.types as Record<string, Field[]>;
  need(s.primaryType === "ReceiveWithAuthorization", "typed.primaryType");
  need(
    onlyTypes(types, ["ReceiveWithAuthorization"]) &&
      sameFields(types.ReceiveWithAuthorization, RECEIVE_WITH_AUTHORIZATION),
    "typed.types",
  );
  const d = s.domain;
  let separator: Hex | null = null;
  try {
    const domainTypes = { EIP712Domain: getTypesForEIP712Domain({ domain: d }) };
    separator = hashDomain({ domain: d, types: domainTypes } as Parameters<typeof hashDomain>[0]);
  } catch {
    separator = null;
  }
  need(
    separator !== null &&
      separator.toLowerCase() === facts.usdgDomainSeparator.toLowerCase() &&
      d.chainId === facts.chainId &&
      sameAddr(d.verifyingContract, facts.usdg),
    "typed.domain",
  );
  const m = s.message;
  need(sameAddr(m.from, intent.owner), "typed.from");
  need(sameAddr(m.to, intent.market), "typed.to");
  need(sameBig(m.value, intent.maxTotal), "typed.value");
  need(sameBig(m.validAfter, 0n), "typed.validAfter");
  need(sameBig(m.validBefore, intent.deadline), "typed.validBefore");
  need(lower(m.nonce) === id, "typed.nonce");
}

function checkPermit2(s: Signable, intent: Intent, facts: GuardFacts): void {
  const types = s.types as Record<string, Field[]>;
  need(s.primaryType === "PermitWitnessTransferFrom", "typed.primaryType");
  need(
    onlyTypes(types, ["PermitWitnessTransferFrom", "TokenPermissions", "ClosariTrade"]) &&
      sameFields(types.PermitWitnessTransferFrom, PERMIT_WITNESS_TRANSFER_FROM) &&
      sameFields(types.TokenPermissions, TOKEN_PERMISSIONS),
    "typed.types",
  );
  const d = s.domain;
  need(
    facts.permit2 !== null &&
      d.name === "Permit2" &&
      d.version === undefined &&
      d.salt === undefined &&
      d.chainId === facts.chainId &&
      sameAddr(d.verifyingContract, facts.permit2),
    "typed.domain",
  );
  const m = s.message;
  const permitted = (m.permitted ?? {}) as Record<string, unknown>;
  need(sameAddr(permitted.token, facts.usdg), "typed.token");
  need(sameBig(permitted.amount, intent.maxTotal), "typed.amount");
  need(sameAddr(m.spender, intent.market), "typed.spender");
  need(sameBig(m.deadline, intent.deadline), "typed.deadline");
  const w = (m.witness ?? {}) as Record<string, unknown>;
  need(
    sameAddr(w.market, intent.market) &&
      sameAddr(w.owner, intent.owner) &&
      sameBig(w.outcome, BigInt(intent.outcome)) &&
      sameBig(w.shares, intent.shares) &&
      sameBig(w.maxTotal, intent.maxTotal) &&
      sameBig(w.deadline, intent.deadline) &&
      sameAddr(w.builder, intent.builder) &&
      lower(w.salt) === lower(intent.salt),
    "typed.witness",
  );
  // Permit2 hashes the witness under the market's WITNESS_TYPE_STRING, so the struct signed must be
  // ClosariTrade field for field, and the market's type string must be exactly the one those fields
  // render. Comparing strings alone would let a crafted field name (one holding ")") pass.
  need(
    sameFields(types.ClosariTrade, CLOSARI_TRADE) &&
      facts.witnessTypeString === EXPECTED_WITNESS_TYPE_STRING,
    "typed.witnessType",
  );
}

/**
 * Throws GuardError naming the first failed check (spec §6.4, in the brief's order). Returns the
 * checked typed data in signing form (null in direct mode): the caller signs exactly this object.
 */
export function checkBuild(order: Order, build: BuildResponse, facts: GuardFacts): Signable | null {
  need(facts.isMarket, "market.known");

  let intent: Intent;
  let id: Hex;
  try {
    intent = intentFromApi(build.intent);
    id = intentHash(intent);
  } catch {
    refuse("intent.shape");
  }
  need(sameAddr(intent.market, order.market), "intent.market");
  need(sameAddr(intent.owner, order.owner), "intent.owner");
  need(intent.outcome === order.outcome, "intent.outcome");
  need(intent.shares === order.shares, "intent.shares");
  need(intent.maxTotal <= order.maxTotal, "intent.maxTotal");
  need(intent.deadline <= BigInt(order.haltTs), "intent.deadline");
  need(intent.deadline <= order.deadline, "intent.deadline"); // B39: never past the requested deadline
  need(sameAddr(intent.builder, order.builder), "intent.builder");
  need(lower(build.intentId) === id, "intentId");

  if (build.mode === "direct") return null; // the site never uses the API's direct calldata
  if (build.mode !== "eip3009" && build.mode !== "permit2") refuse("mode");
  need(build.typedData !== null && build.typedData !== undefined, "typed.present");

  let s: Signable;
  try {
    s = typedDataForSigning(build.typedData as TypedDataJson);
  } catch {
    refuse("typed.shape");
  }
  if (build.mode === "eip3009") checkEip3009(s, intent, id, facts);
  else checkPermit2(s, intent, facts);
  return s;
}

/** buy: on-chain gross + fee must not exceed the bound; sell: on-chain gross − fee must reach it. */
export function checkQuoteBound(side: "buy" | "sell", onChain: bigint, bound: bigint): void {
  const ok = side === "buy" ? onChain <= bound : onChain >= bound;
  if (!ok) {
    throw new GuardError(
      "quote.bound",
      "The on-chain price moved past your limit. Review the new quote.",
    );
  }
}
