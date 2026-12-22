import { describe, expect, test } from "bun:test";
import {
  apiKeyHash,
  fromMature,
  restakeWarning,
  stakedText,
  tierOf,
  tiersUnset,
  unstakedText,
  unstakeWarning,
  WARMUP_SECONDS,
  warmupEnd,
} from "../../src/live/staking.ts";

const E = 10n ** 18n;

describe("staking", () => {
  test("tierOf counts thresholds at or below mature stake", () => {
    const t = [1_000n * E, 10_000n * E, 100_000n * E];
    expect(tierOf(t, 0n)).toBe(0);
    expect(tierOf(t, 999n * E)).toBe(0);
    expect(tierOf(t, 1_000n * E)).toBe(1);
    expect(tierOf(t, 50_000n * E)).toBe(2);
    expect(tierOf(t, 100_000n * E)).toBe(3);
    expect(tierOf(t, 10n ** 30n)).toBe(3);
  });

  test("all-zero thresholds are unset", () => {
    expect(tiersUnset([0n, 0n, 0n])).toBe(true);
    expect(tierOf([0n, 0n, 0n], 5n * E)).toBeNull();
    expect(tiersUnset([1n, 2n, 3n])).toBe(false);
  });

  test("warmupEnd is since + 7 days, only with stake warming up", () => {
    expect(WARMUP_SECONDS).toBe(7 * 24 * 3600);
    expect(warmupEnd(5n, 1_795_000_000)).toBe(1_795_000_000 + 604_800);
    expect(warmupEnd(0n, 0)).toBeNull();
    expect(warmupEnd(0n, 1_795_000_000)).toBeNull();
  });

  test("unstaking takes the warming stake first", () => {
    expect(fromMature(5n * E, 10n * E)).toBe(0n);
    expect(fromMature(10n * E, 10n * E)).toBe(0n);
    expect(fromMature(15n * E, 10n * E)).toBe(5n * E);
    expect(unstakeWarning(10n * E, 10n * E)).toBeNull();
    expect(unstakeWarning(15n * E, 10n * E)).toBe(
      "This takes 5.00 CLSR from mature stake, which lowers your discount tier at once.",
    );
  });

  test("a confirmed stake names what was credited; without its event, no amount", () => {
    expect(stakedText(990n * E)).toBe("Staked 990.00 CLSR. It counts after the 7-day warm-up.");
    expect(stakedText(null)).toBe("Stake confirmed. It counts after the 7-day warm-up.");
  });

  test("a confirmed unstake names what left the stake, not what the wallet received", () => {
    expect(unstakedText(500n * E)).toBe("500.00 CLSR left your stake.");
  });

  test("restakeWarning names the warming lot", () => {
    expect(restakeWarning(0n)).toBeNull();
    expect(restakeWarning(2n * E)).toBe(
      "Adding stake restarts the 7-day warm-up for the 2.00 CLSR still warming up.",
    );
  });

  test("apiKeyHash is the SHA-256 of the UTF-8 key", async () => {
    expect(await apiKeyHash("abc")).toBe(
      "0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(await apiKeyHash("é")).toBe(
      `0x${new Bun.CryptoHasher("sha256").update("é").digest("hex")}`,
    );
  });
});
