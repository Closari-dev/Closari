import { describe, expect, test } from "bun:test";
import {
  bpsChange,
  bpsToPct,
  changePct,
  etClockTs,
  etDateTime,
  etTime,
  etWithLocal,
  formatClsr,
  formatShares,
  formatUnits6,
  formatUsdg,
  isTxHash,
  localClock,
  MINUS,
  parseAmount,
  parseClsr,
  parseShares,
  parseUsdg,
  plainUnits,
  price8ToUsd,
  shortAddress,
  spanText,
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
  test("the reader's clock beside ET", () => {
    const halt = 1_795_617_000; // Wed 2026-11-25 09:30 ET
    expect(etWithLocal(halt, "Europe/Athens")).toBe("09:30 ET (16:30 your time)");
    expect(etWithLocal(halt, "Europe/London")).toBe("09:30 ET (14:30 your time)");
    // On New York time there is nothing to add; Chicago is an hour behind.
    expect(etWithLocal(halt, "America/New_York")).toBe("09:30 ET");
    expect(localClock(halt, "America/Chicago")).toBe("08:30");
    // Another day there: the weekday is named.
    expect(localClock(halt + 23_700, "Asia/Tokyo")).toBe("Thu 06:05");
  });
  test("a rule's time as a moment of today, in winter and in summer", () => {
    const noon = (iso: string) => Date.parse(`${iso}T16:00:00Z`) / 1000;
    expect(etClockTs("09:30", noon("2026-11-25"))).toBe(1_795_617_000);
    expect(etDateTime(etClockTs("09:30", noon("2026-07-01")))).toBe("2026-07-01 09:30 ET");
    expect(etDateTime(etClockTs("16:05", noon("2027-03-14")))).toBe("2027-03-14 16:05 ET");
  });
  test("spanText", () => {
    expect([-5, 59, 60, 3_599, 3_600, 11_520, 172_799, 235_000].map(spanText)).toEqual([
      "less than a minute",
      "less than a minute",
      "1 min",
      "59 min",
      "1 h 0 min",
      "3 h 12 min",
      "47 h 59 min",
      "2 d 17 h",
    ]);
  });
  test("parseShares: parts of a share too, never nothing or more than a million", () => {
    expect(parseShares("100")).toBe(100_000_000n);
    expect(parseShares("0.5")).toBe(500_000n);
    expect(parseShares("1000000")).toBe(1_000_000_000_000n);
    for (const x of ["", "0", "0.0", "-1", "1e3", "1,5", "0.0000001", "1000000.1", "x"])
      expect(parseShares(x)).toBeNull();
  });
  test("an amount under a cent keeps its digits", () => {
    expect(formatUsdg(2_830n)).toBe("0.0028 USDG");
    expect(formatUsdg(12n)).toBe("0.000012 USDG");
    expect(formatUsdg(10_000n)).toBe("0.01 USDG");
    expect(formatUsdg(0n)).toBe("0.00 USDG");
    expect(formatUsdg(-2_830n)).toBe("−0.0028 USDG");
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
