// Pyth accumulator updates ("PNAU", Wormhole Merkle): the update, its VAA, the payload root and the price messages.
// Layouts follow Pyth's PythAccumulator.sol / MerkleTree.sol and Wormhole's Messages.sol (parseVM, verifySignatures).
import { type Hex, keccak256 } from "viem";
import { ByteReader, equalBytes, hexToU8, u8ToHex } from "./bytes.ts";

export const ACCUMULATOR_MAGIC = 0x504e4155; // "PNAU"
export const PAYLOAD_MAGIC = 0x41555756; // "AUWV"
/** PythAccumulator.MAJOR_VERSION; minor versions are forward compatible (minimum 0). */
export const ACCUMULATOR_MAJOR = 1;
/** Wormhole's parseVM accepts only VAA version 1. */
export const VAA_VERSION = 1;
export const PYTHNET_CHAIN_ID = 26;
/** A fallback emitter, used only when guardian-sets.json pins no data source, and by the synthetic test fixtures.
 *  The verifier checks VAAs against the pinned `dataSources` (PYTH_TRUST), which scripts/guardian-sets.ts reads from
 *  Pyth's validDataSources() on 4663: there Pythnet (chain 26) emits as 0x5079… (spec P18). Re-run the script when
 *  Pyth rotates its guardian set or data sources. */
export const PYTH_ACCUMULATOR_EMITTER: Hex =
  "0xe101faedac5851e32b9b23b5f9411a8c2bac4aae3ed4dd7b811dd1a72ea4aa71";

/** `v` is the raw wire byte (0 or 1); Wormhole's parseVM adds 27 before ecrecover. */
export type VaaSignature = { index: number; r: Hex; s: Hex; v: number };
export type Vaa = {
  version: number;
  guardianSetIndex: number;
  signatures: VaaSignature[];
  body: Uint8Array;
  emitterChain: number;
  emitterAddress: Hex;
  sequence: bigint;
  payload: Uint8Array;
};
export type MerkleUpdate = { message: Uint8Array; proof: Uint8Array[] };
export type AccumulatorUpdate = { major: number; minor: number; vaa: Vaa; updates: MerkleUpdate[] };
export type PriceMessage = {
  feedId: Hex;
  price: bigint;
  conf: bigint;
  expo: number;
  publishTime: number;
  prevPublishTime: number;
  emaPrice: bigint;
  emaConf: bigint;
};

export const isAccumulator = (h: Hex) => h.toLowerCase().startsWith("0x504e4155");

/** Wormhole VM: version, guardian set index, signatures (index, r, s, v), then the signed body. */
export function parseVaa(b: Uint8Array): Vaa {
  const r = new ByteReader(b);
  const version = r.u8();
  const guardianSetIndex = r.u32();
  const n = r.u8();
  const signatures: VaaSignature[] = [];
  for (let i = 0; i < n; i++)
    signatures.push({ index: r.u8(), r: u8ToHex(r.bytes(32)), s: u8ToHex(r.bytes(32)), v: r.u8() });
  const body = b.slice(r.offset);
  const br = new ByteReader(body);
  br.u32(); // timestamp
  br.u32(); // nonce
  const emitterChain = br.u16();
  const emitterAddress = u8ToHex(br.bytes(32));
  const sequence = br.u64();
  br.u8(); // consistency level
  return {
    version,
    guardianSetIndex,
    signatures,
    body,
    emitterChain,
    emitterAddress,
    sequence,
    payload: br.rest(),
  };
}

/** Throws RangeError on a malformed update, as Pyth reverts InvalidUpdateData (trailing bytes included). The major
 *  and VAA versions are returned, not enforced, so the verifier can report them as its `magic` check. */
export function parseAccumulatorUpdate(h: Hex): AccumulatorUpdate {
  const r = new ByteReader(hexToU8(h));
  if (r.u32() !== ACCUMULATOR_MAGIC) throw new RangeError("not an accumulator update");
  const major = r.u8();
  const minor = r.u8();
  r.bytes(r.u8()); // trailing header
  if (r.u8() !== 0) throw new RangeError("not a Wormhole Merkle update");
  const vaa = parseVaa(r.bytes(r.u16()));
  const updates: MerkleUpdate[] = [];
  const count = r.u8();
  for (let i = 0; i < count; i++) {
    const message = r.bytes(r.u16());
    const proof: Uint8Array[] = [];
    const nodes = r.u8();
    for (let j = 0; j < nodes; j++) proof.push(r.bytes(20));
    updates.push({ message, proof });
  }
  if (r.remaining !== 0) throw new RangeError("trailing bytes after the last update");
  return { major, minor, vaa, updates };
}

/** The Merkle root a VAA signs: "AUWV", update type 0, slot, ring size, root (20 bytes). Later bytes are ignored,
 *  as Pyth does for forward compatibility. */
export function parsePayloadRoot(p: Uint8Array): Uint8Array {
  const r = new ByteReader(p);
  if (r.u32() !== PAYLOAD_MAGIC) throw new RangeError("payload magic");
  if (r.u8() !== 0) throw new RangeError("payload type");
  r.u64(); // slot
  r.u32(); // ring size
  return r.bytes(20);
}

/** PythAccumulator.parsePriceFeedMessage: type 0, id, price, conf, expo, publishTime, prevPublishTime, EMA. */
export function parsePriceMessage(m: Uint8Array): PriceMessage {
  const r = new ByteReader(m);
  if (r.u8() !== 0) throw new RangeError("not a price feed message");
  return {
    feedId: u8ToHex(r.bytes(32)),
    price: r.i64(),
    conf: r.u64(),
    expo: r.i32(),
    publishTime: Number(r.u64()),
    prevPublishTime: Number(r.u64()),
    emaPrice: r.i64(),
    emaConf: r.u64(),
  };
}

/** MerkleTree.hash: the first 20 bytes of keccak256. */
export const keccak160 = (b: Uint8Array): Uint8Array => hexToU8(keccak256(b)).slice(0, 20);
/** MerkleTree.leafHash: prefix 0. */
export const leafHash = (message: Uint8Array) => keccak160(Uint8Array.of(0, ...message));
function less(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  return false;
}
/** MerkleTree.nodeHash: prefix 1, the smaller child first. */
export const nodeHash = (a: Uint8Array, b: Uint8Array) =>
  less(b, a) ? keccak160(Uint8Array.of(1, ...b, ...a)) : keccak160(Uint8Array.of(1, ...a, ...b));
export function merkleRoot(leaf: Uint8Array, proof: readonly Uint8Array[]): Uint8Array {
  return proof.reduce((acc, node) => nodeHash(acc, node), leaf);
}
export const rootMatches = (leaf: Uint8Array, proof: readonly Uint8Array[], root: Uint8Array) =>
  equalBytes(merkleRoot(leaf, proof), root);
/** Wormhole signs keccak256(keccak256(body)). */
export const vaaDigest = (body: Uint8Array): Hex => keccak256(keccak256(body));
