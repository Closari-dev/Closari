import { describe, expect, test } from "bun:test";
import { iLMSRMarketAbi } from "@closari/core";
import {
  type Address,
  encodeAbiParameters,
  encodeEventTopics,
  type Hex,
  type Log,
  parseAbi,
} from "viem";
import type { Intent } from "../../src/trade/intent.ts";
import { isIntentExecution } from "../../src/trade/supersede.ts";

const USDG: Address = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const MARKET: Address = "0x1111111111111111111111111111111111111111";
const OWNER: Address = "0x2222222222222222222222222222222222222222";
const OTHER: Address = "0x3333333333333333333333333333333333333333";
const ZERO: Address = "0x0000000000000000000000000000000000000000";
const usdgEvents = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)",
]);
const t: Intent = {
  market: MARKET,
  owner: OWNER,
  outcome: 1,
  shares: 1_000_000n,
  maxTotal: 600_000n,
  deadline: 2_000_000_000n,
  builder: ZERO,
  salt: `0x${"01".repeat(32)}`,
};
const NONCE: Hex = `0x${"aa".repeat(32)}`;

const log = (address: Address, topics: Hex[], data: Hex): Log =>
  ({ address, topics, data, blockNumber: 1n, logIndex: 0, transactionHash: NONCE }) as never;
const trade = (
  over: Partial<{ owner: Address; outcome: number; shares: bigint; isBuy: boolean }> = {},
) =>
  log(
    MARKET,
    encodeEventTopics({
      abi: iLMSRMarketAbi,
      eventName: "Trade",
      args: { owner: over.owner ?? OWNER, outcome: over.outcome ?? 1, builder: ZERO },
    }) as Hex[],
    encodeAbiParameters(
      [
        { type: "bool" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "uint256[]" },
      ],
      [over.isBuy ?? true, over.shares ?? 1_000_000n, 500_000n, 5_000n, [1n, 2n]],
    ),
  );
const transfer = (from: Address, to: Address, value: bigint) =>
  log(
    USDG,
    encodeEventTopics({ abi: usdgEvents, eventName: "Transfer", args: { from, to } }) as Hex[],
    encodeAbiParameters([{ type: "uint256" }], [value]),
  );
const auth = (eventName: "AuthorizationUsed" | "AuthorizationCanceled") =>
  log(
    USDG,
    encodeEventTopics({
      abi: usdgEvents,
      eventName,
      args: { authorizer: OWNER, nonce: NONCE },
    }) as Hex[],
    "0x",
  );

describe("superseded only when the intent was traded (fix round 2)", () => {
  test("EIP-3009: the market's Trade and the pull of exactly maxTotal to the market", () => {
    const pull = transfer(OWNER, MARKET, t.maxTotal);
    expect(isIntentExecution(t, USDG, [auth("AuthorizationUsed"), pull, trade()])).toBe(true);
  });
  test("a cancellation, or an authorisation paid elsewhere, is not a trade", () => {
    expect(isIntentExecution(t, USDG, [auth("AuthorizationCanceled")])).toBe(false);
    expect(
      isIntentExecution(t, USDG, [auth("AuthorizationUsed"), transfer(OWNER, OWNER, 1n)]),
    ).toBe(false);
  });
  test("a trade that is not this intent's is not a match", () => {
    const pull = transfer(OWNER, MARKET, t.maxTotal);
    expect(isIntentExecution(t, USDG, [pull, trade({ shares: 2_000_000n })])).toBe(false);
    expect(isIntentExecution(t, USDG, [pull, trade({ outcome: 0 })])).toBe(false);
    expect(isIntentExecution(t, USDG, [pull, trade({ owner: OTHER })])).toBe(false);
    expect(isIntentExecution(t, USDG, [pull, trade({ isBuy: false })])).toBe(false);
    // A direct buy pulls the exact cost, not maxTotal.
    expect(isIntentExecution(t, USDG, [transfer(OWNER, MARKET, 505_000n), trade()])).toBe(false);
    // A pull from another token contract does not count.
    const fake = { ...transfer(OWNER, MARKET, t.maxTotal), address: OTHER } as Log;
    expect(isIntentExecution(t, USDG, [fake, trade()])).toBe(false);
  });
});
