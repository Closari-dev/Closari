import { describe, expect, test } from "bun:test";
import { chance, fromBase, isoTime, toBase, UnitError, usdg } from "../../src/units.ts";

describe("units (spec D5)", () => {
  test("whole units to base units, 6 decimals", () => {
    expect(toBase("shares", "100")).toBe(100_000_000n);
    expect(toBase("shares", "2.5")).toBe(2_500_000n);
    expect(toBase("shares", "0.000001")).toBe(1n);
    expect(toBase("shares", " 7 ")).toBe(7_000_000n);
    expect(toBase("x", "123456789012345678901234567890")).toBe(
      123456789012345678901234567890n * 10n ** 6n,
    );
  });
  test("malformed, signed, exponent and over-precise values are refused", () => {
    for (const v of ["", "-1", "+1", "1e6", "1.", ".5", "1.0000001", "0x10", "1,5", "abc"]) {
      expect(() => toBase("shares", v)).toThrow(UnitError);
    }
    let err: UnitError | undefined;
    try {
      toBase("maxTotal", "1.1234567");
    } catch (e) {
      err = e as UnitError;
    }
    expect([err?.field, err?.issue]).toEqual(["maxTotal", "at most 6 decimals"]);
  });
  test("zero is refused when positive is required", () => {
    expect(toBase("shares", "0")).toBe(0n);
    expect(() => toBase("shares", "0.000000", { positive: true })).toThrow(UnitError);
  });
  test("display helpers truncate and label", () => {
    expect(fromBase(2_500_000n)).toBe("2.5");
    expect(fromBase("100000000")).toBe("100");
    expect(fromBase(1n)).toBe("0.000001");
    expect(usdg(62_720_000n)).toBe("62.72 USDC");
    expect(usdg("62729999")).toBe("62.72 USDC");
    expect(usdg(9_999n)).toBe("0.009999 USDC");
    expect(usdg(0n)).toBe("0.00 USDC");
    // A trade in a small market: 1.02 for 1.0199 would be right to the cent, and hide the fee.
    expect(usdg(1_019_999n)).toBe("1.0199 USDC");
    expect(usdg(2_500_000n)).toBe("2.50 USDC");
    expect(usdg(9_999_999n)).toBe("9.9999 USDC");
    expect(usdg(10_019_999n)).toBe("10.01 USDC");
    expect(chance("624100000000000000")).toBe("0.6241");
    expect(chance(10n ** 18n)).toBe("1.0000");
    expect(chance("999999999999999")).toBe("0.0009");
    expect(isoTime(1_795_640_400)).toBe(new Date(1_795_640_400_000).toISOString());
  });
});
