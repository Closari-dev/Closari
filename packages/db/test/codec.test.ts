import { describe, expect, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { encodeNotify, jsonSafe, schema, toAddress, toBytes, toHex } from "../src/index.ts";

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
  test("M-7: bytea writers reject malformed hex instead of truncating it", () => {
    const cols = getTableColumns(schema.markets);
    const addr = cols.address;
    expect(() => addr.mapToDriverValue("0x12")).toThrow(TypeError);
    expect(() => addr.mapToDriverValue(`0x${"zz".repeat(20)}` as never)).toThrow(TypeError);
    expect(() => addr.mapToDriverValue(`0x${"1".repeat(39)}` as never)).toThrow(TypeError);
    expect(addr.mapToDriverValue(`0x${"ab".repeat(20)}` as never)).toHaveLength(20);
    expect(() => cols.blockHash.mapToDriverValue("0xabc" as never)).toThrow(TypeError);
    expect(() => toBytes("0xzz")).toThrow(TypeError);
  });
  test("M-7: the notify error reports the byte count", () => {
    const big = {
      type: "prices",
      market: "0x",
      block: 1,
      ts: 1,
      pricesWad: Array(400).fill("1".repeat(30)),
    };
    expect(() => encodeNotify(big as never)).toThrow(/\d+ bytes/);
  });
});
