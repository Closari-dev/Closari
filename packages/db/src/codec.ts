import { type Address, getAddress, type Hex } from "viem";
import { hexBytes } from "./bytes.ts";

export const toBytes = (h: Hex | Address): Buffer => hexBytes(h);
export const toAddress = (b: Uint8Array): Address =>
  getAddress(`0x${Buffer.from(b).toString("hex")}`);
export const toHex = (b: Uint8Array): Hex => `0x${Buffer.from(b).toString("hex")}`;
/** JSON-safe copy: bigints become decimal strings (jsonb columns, NOTIFY payloads). */
export const jsonSafe = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
