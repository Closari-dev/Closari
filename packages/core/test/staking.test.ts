// Whoever holds one key can put any contract at the address that the factory keeps for staking. It counts only with our code.
import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hex, keccak256 } from "viem";
import { chain, isOurStaking } from "../src/index.ts";

const ELSEWHERE = `0x${"07".repeat(20)}` as const;
const pinned = chain.STAKING.codeHash;
afterEach(() => {
  chain.STAKING.codeHash = pinned;
});

test("at the reserved address on Base only the code of the record is ours", () => {
  const code = "0x6001" as Hex;
  chain.STAKING.codeHash = null;
  for (const at of [chain.STAKING.address, chain.STAKING.address.toLowerCase() as Hex])
    expect(isOurStaking(at, code)).toBe(false);
  chain.STAKING.codeHash = keccak256(code);
  expect(isOurStaking(chain.STAKING.address, code)).toBe(true);
  expect(isOurStaking(chain.STAKING.address, "0x6002")).toBe(false);
});

test("nothing there is no staking, and a chain of our own has its contract at another address", () => {
  for (const at of [chain.STAKING.address, ELSEWHERE])
    for (const none of [undefined, "0x"] as const) expect(isOurStaking(at, none)).toBe(false);
  expect(isOurStaking(ELSEWHERE, "0x6001")).toBe(true);
});

test("core has the address and the code hash of the record of the deploy", () => {
  const path = join(import.meta.dir, "../../../contracts/deployments/8453.json");
  const { addresses, staking } = JSON.parse(readFileSync(path, "utf8"));
  expect(pinned).toBe(staking?.codeHash ?? null);
  expect(chain.STAKING.address).toBe(addresses.staking);
});
