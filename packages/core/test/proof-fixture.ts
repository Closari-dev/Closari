// Test-only builders: a MockPyth update and a Pyth accumulator update (PNAU, Wormhole Merkle) signed by throwaway
// guardian keys. Nothing here is a real Pyth or Wormhole key.
import {
  type Address,
  concat,
  encodeAbiParameters,
  type Hex,
  keccak256,
  numberToHex,
  toHex,
} from "viem";
import { privateKeyToAddress, sign } from "viem/accounts";
import {
  leafHash,
  nodeHash,
  PYTH_ACCUMULATOR_EMITTER,
  PYTHNET_CHAIN_ID,
} from "../src/proof/accumulator.ts";

const u = (n: number | bigint, bytes: number): Hex =>
  numberToHex(BigInt.asUintN(bytes * 8, BigInt(n)), { size: bytes });

export type Px = {
  feedId: Hex;
  price: bigint;
  conf: bigint;
  expo: number;
  publishTime: number;
  prevPublishTime: number;
};

const PRICE = [
  { name: "price", type: "int64" },
  { name: "conf", type: "uint64" },
  { name: "expo", type: "int32" },
  { name: "publishTime", type: "uint256" },
] as const;
const FEED = [
  {
    type: "tuple",
    components: [
      { name: "id", type: "bytes32" },
      { name: "price", type: "tuple", components: PRICE },
      { name: "emaPrice", type: "tuple", components: PRICE },
    ],
  },
  { type: "uint64" },
] as const;

/** The MockPyth layout: abi.encode(PriceFeed, uint64 prevPublishTime). */
export function mockUpdate(p: Px): Hex {
  const x = { price: p.price, conf: p.conf, expo: p.expo, publishTime: BigInt(p.publishTime) };
  return encodeAbiParameters(FEED, [
    { id: p.feedId, price: x, emaPrice: x },
    BigInt(p.prevPublishTime),
  ]);
}

/** A Pyth PriceFeedMessage (85 bytes, big-endian). */
export function priceMessage(p: Px): Hex {
  return concat([
    u(0, 1),
    p.feedId,
    u(p.price, 8),
    u(p.conf, 8),
    u(p.expo, 4),
    u(p.publishTime, 8),
    u(p.prevPublishTime, 8),
    u(p.price, 8),
    u(p.conf, 8),
  ]);
}

export const GUARDIAN_KEYS: Hex[] = Array.from({ length: 19 }, (_, i) =>
  keccak256(toHex(`closari-test-guardian:${i}`)),
);
export const GUARDIANS: Address[] = GUARDIAN_KEYS.map((k) => privateKeyToAddress(k));

/** One update per message (4 messages, a power of two), all under one signed Merkle root. */
export async function accumulatorUpdates(o: {
  messages: Hex[];
  setIndex: number;
  signers?: number[];
  emitterChain?: number;
  emitter?: Hex;
}): Promise<Hex[]> {
  const leaves = o.messages.map((m) => leafHash(hexBytes(m)));
  const levels: Uint8Array[][] = [leaves];
  while ((levels.at(-1) as Uint8Array[]).length > 1) {
    const cur = levels.at(-1) as Uint8Array[];
    const next: Uint8Array[] = [];
    for (let i = 0; i < cur.length; i += 2)
      next.push(nodeHash(cur[i] as Uint8Array, cur[i + 1] as Uint8Array));
    levels.push(next);
  }
  const root = (levels.at(-1) as Uint8Array[])[0] as Uint8Array;
  const payload = concat([toHex("AUWV"), u(0, 1), u(12_345, 8), u(10_000, 4), toHex(root)]);
  const body = concat([
    u(1_795_640_400, 4),
    u(0, 4),
    u(o.emitterChain ?? PYTHNET_CHAIN_ID, 2),
    o.emitter ?? PYTH_ACCUMULATOR_EMITTER,
    u(7, 8),
    u(1, 1),
    payload,
  ]);
  const digest = keccak256(keccak256(body));
  const signers = o.signers ?? GUARDIAN_KEYS.map((_, i) => i);
  const sigs: Hex[] = [];
  for (const i of signers) {
    const s = await sign({ hash: digest, privateKey: GUARDIAN_KEYS[i] as Hex, to: "object" });
    sigs.push(concat([u(i, 1), s.r, s.s, u(s.yParity ?? 0, 1)]));
  }
  const vaa = concat([u(1, 1), u(o.setIndex, 4), u(sigs.length, 1), ...sigs, body]);
  const vaaLen = (vaa.length - 2) / 2;
  return o.messages.map((m, idx) => {
    const proof: Hex[] = [];
    let k = idx;
    for (const lvl of levels.slice(0, -1)) {
      proof.push(toHex(lvl[k ^ 1] as Uint8Array));
      k >>= 1;
    }
    const msgLen = (m.length - 2) / 2;
    return concat([
      toHex("PNAU"),
      u(1, 1),
      u(0, 1),
      u(0, 1),
      u(0, 1),
      u(vaaLen, 2),
      vaa,
      u(1, 1),
      u(msgLen, 2),
      m,
      u(proof.length, 1),
      ...proof,
    ]);
  });
}

export const hexBytes = (h: Hex): Uint8Array => Uint8Array.from(Buffer.from(h.slice(2), "hex"));

/** Flips one byte of a hex string at byte offset `at`. */
export function flip(h: Hex, at: number): Hex {
  const b = hexBytes(h);
  b[at] = (b[at] as number) ^ 0xff;
  return toHex(b);
}

/** Sets one byte of a hex string at byte offset `at`. */
export function setByte(h: Hex, at: number, value: number): Hex {
  const b = hexBytes(h);
  b[at] = value;
  return toHex(b);
}
