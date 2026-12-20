import { describe, expect, test } from "bun:test";
import {
  bpsChange,
  bpsToPct,
  changePct,
  etDateTime,
  etTime,
  formatClsr,
  formatShares,
  formatUnits6,
  formatUsdg,
  isTxHash,
  MINUS,
  parseAmount,
  parseClsr,
  parseUsdg,
  parseWholeShares,
  plainUnits,
  price8ToUsd,
  shortAddress,
  wadToCents,
  wadToPct,
} from "../../src/live/format.ts";

describe("format", () => {
  test("formatUnits6", () => {
    expect(formatUnits6(1_234_567_890n)).toBe("1,234.57");
    expect(formatUnits6(-1_005_000n)).toBe(`${MINUS}1.01`);
    expect(formatUnits6(0n)).toBe("0.00");
    expect(formatUnits6(1_500_000n, 0)).toBe("2");
    expect(formatUsdg(1_000_000n)).toBe("1.00 USDG");
  });
  test("formatShares", () => {
    expect(formatShares(100_000_000n)).toBe("100");
    expect(formatShares(1_500_000n)).toBe("1.5");
    expect(formatShares(1n)).toBe("0.000001");
  });
  test("wad helpers", () => {
    expect(wadToCents(624_000_000_000_000_000n)).toBe("62.4¢");
    expect(wadToCents(1n)).toBe("0.0¢");
    expect(wadToPct(624_000_000_000_000_000n)).toBe("62.4%");
  });
  test("price8ToUsd and bpsToPct", () => {
    expect(price8ToUsd(19_012_345_678n)).toBe("$190.12");
    expect(bpsToPct(50)).toBe("0.50%");
    expect(bpsToPct(50n, 1)).toBe("0.5%");
  });
  test("bpsChange", () => {
    expect(bpsChange(41)).toBe("+0.41%");
    expect(bpsChange(-12)).toBe("\u22120.12%");
    expect(bpsChange(0)).toBe("0.00%");
    expect(bpsChange(null)).toBe("\u2014");
  });

  test("changePct", () => {
    expect(changePct(10n ** 18n, 1_004_100_000_000_000_000n)).toBe("+0.41%");
    expect(changePct(10n ** 18n, 998_800_000_000_000_000n)).toBe(`${MINUS}0.12%`);
    expect(changePct(10n ** 18n, 10n ** 18n)).toBe("0.00%");
  });
  test("ET time", () => {
    expect(etTime(1_795_639_800)).toBe("15:50 ET");
    expect(etTime(1_783_108_200)).toBe("15:50 ET");
    expect(etDateTime(1_795_639_800)).toBe("2026-11-25 15:50 ET");
  });
  test("parseWholeShares", () => {
    expect(parseWholeShares("100")).toBe(100_000_000n);
    for (const s of ["0", "1.5", "1e3", "-1", "1000001", "", " 1"]) {
      expect(parseWholeShares(s)).toBeNull();
    }
  });
  test("parseUsdg", () => {
    expect(parseUsdg("12.5")).toBe(12_500_000n);
    for (const s of ["1.1234567", "0", "-1", "1e2", " 1", "."]) expect(parseUsdg(s)).toBeNull();
  });
  test("shortAddress", () => {
    expect(shortAddress("0x1234567890abcdef1234567890abcdef12345678")).toBe("0x1234…5678");
  });
  test("parseAmount, parseClsr", () => {
    expect(parseAmount("1.5", 2)).toBe(150n);
    expect(parseAmount("1.555", 2)).toBeNull();
    expect(parseAmount(".5", 6)).toBe(500_000n);
    expect(parseClsr("1000")).toBe(1000n * 10n ** 18n);
    expect(parseClsr("0.000000000000000001")).toBe(1n);
    for (const s of ["", "0", "0.0", "-1", "1e3", "1,000", "0.0000000000000000001"]) {
      expect(parseClsr(s)).toBeNull();
    }
  });

  test("formatClsr", () => {
    expect(formatClsr(1234n * 10n ** 18n + 5n * 10n ** 15n)).toBe("1,234.01 CLSR");
    expect(formatClsr(0n)).toBe("0.00 CLSR");
  });

  test("plainUnits round-trips through parseAmount", () => {
    expect(plainUnits(1_500_000n, 6)).toBe("1.5");
    expect(plainUnits(2_000_000n, 6)).toBe("2");
    expect(plainUnits(1n, 18)).toBe("0.000000000000000001");
    expect(parseClsr(plainUnits(123_456_789_000_000_000_001n, 18))).toBe(
      123_456_789_000_000_000_001n,
    );
  });
});

describe("isTxHash", () => {
  test("only a 32-byte 0x hash links to the explorer", () => {
    expect(isTxHash(`0x${"ab".repeat(32)}`)).toBe(true);
    expect(isTxHash(`0x${"AB".repeat(32)}`)).toBe(true);
    expect(isTxHash(`0x${"ab".repeat(31)}`)).toBe(false);
    expect(isTxHash(`0x${"ab".repeat(32)}/../x`)).toBe(false);
    expect(isTxHash("javascript:alert(1)")).toBe(false);
    expect(isTxHash(null)).toBe(false);
  });
});
