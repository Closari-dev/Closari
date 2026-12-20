import { describe, expect, test } from "bun:test";
import { encodeNotify, jsonSafe, toAddress, toBytes, toHex } from "../src/index.ts";

describe("codecs", () => {
  test("addresses come back EIP-55, bytes lowercase", () => {
    const a = "0x5fc5360d0400a0fd4f2af552add042d716f1d168";
    expect(toAddress(toBytes(a))).toBe("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
    expect(toHex(toBytes("0xABcd"))).toBe("0xabcd");
  });
  test("jsonSafe turns bigints into strings", () => {
    expect(jsonSafe({ a: 1n, b: [2n] })).toEqual({ a: "1", b: ["2"] });
  });
  test("notify payloads stay under Postgres's limit", () => {
    expect(() => encodeNotify({ type: "reorg", fromBlock: 7 })).not.toThrow();
    const big = {
      type: "prices",
      market: "0x",
      block: 1,
      ts: 1,
      pricesWad: Array(400).fill("1".repeat(30)),
    } as const;
    expect(() => encodeNotify(big as never)).toThrow(RangeError);
  });
});
