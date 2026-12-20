import {
  type Address,
  encodeAbiParameters,
  getAddress,
  type Hex,
  keccak256,
  type TypedDataDomain,
  toBytes,
} from "viem";

export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const TRADE_TYPE =
  "ClosariTrade(address market,address owner,uint8 outcome,uint256 shares,uint256 maxTotal,uint64 deadline,address builder,bytes32 salt)";
export const TRADE_TYPEHASH = keccak256(toBytes(TRADE_TYPE));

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
export type IntentJson = {
  market: string;
  owner: string;
  outcome: number;
  shares: string;
  maxTotal: string;
  deadline: string;
  builder: string;
  salt: string;
};

/** LMSRMarket._intentHash: the EIP-3009 nonce and the Permit2 witness (Backend §3.10). */
export function intentHash(t: Intent): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "address" },
        { type: "uint8" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint64" },
        { type: "address" },
        { type: "bytes32" },
      ],
      [
        TRADE_TYPEHASH,
        t.market,
        t.owner,
        t.outcome,
        t.shares,
        t.maxTotal,
        t.deadline,
        t.builder,
        t.salt,
      ],
    ),
  );
}

export const intentJson = (t: Intent): IntentJson => ({
  ...t,
  shares: t.shares.toString(),
  maxTotal: t.maxTotal.toString(),
  deadline: t.deadline.toString(),
});
export const intentFromJson = (j: IntentJson): Intent => ({
  market: getAddress(j.market),
  owner: getAddress(j.owner),
  outcome: Number(j.outcome),
  shares: BigInt(j.shares),
  maxTotal: BigInt(j.maxTotal),
  deadline: BigInt(j.deadline),
  builder: getAddress(j.builder),
  salt: j.salt.toLowerCase() as Hex,
});

const CLOSARI_TRADE = [
  { name: "market", type: "address" },
  { name: "owner", type: "address" },
  { name: "outcome", type: "uint8" },
  { name: "shares", type: "uint256" },
  { name: "maxTotal", type: "uint256" },
  { name: "deadline", type: "uint64" },
  { name: "builder", type: "address" },
  { name: "salt", type: "bytes32" },
] as const;

export const RECEIVE_WITH_AUTHORIZATION = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
] as const;

export function eip3009TypedData(domain: TypedDataDomain, t: Intent) {
  return {
    domain,
    types: { ReceiveWithAuthorization: RECEIVE_WITH_AUTHORIZATION },
    primaryType: "ReceiveWithAuthorization" as const,
    message: {
      from: t.owner,
      to: t.market,
      value: t.maxTotal,
      validAfter: 0n,
      validBefore: t.deadline,
      nonce: intentHash(t),
    },
  };
}

/** Permit2 PermitWitnessTransferFrom with the market as spender and the intent as witness (nonce = intent hash). */
export function permit2TypedData(chainId: number, usdg: Address, t: Intent) {
  return {
    domain: { name: "Permit2", chainId, verifyingContract: PERMIT2 },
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
      ClosariTrade: CLOSARI_TRADE,
    },
    primaryType: "PermitWitnessTransferFrom" as const,
    message: {
      permitted: { token: usdg, amount: t.maxTotal },
      spender: t.market,
      nonce: BigInt(intentHash(t)),
      deadline: t.deadline,
      witness: t,
    },
  };
}

/** Typed data as JSON (bigints as decimal strings, D30). */
export const jsonSafeTyped = (td: unknown): unknown =>
  JSON.parse(JSON.stringify(td, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
