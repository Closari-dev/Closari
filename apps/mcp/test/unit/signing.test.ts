import { describe, expect, test } from "bun:test";
import { recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type JsonTypedData, toViemTypedData } from "../../src/signing.ts";
import { BUILD_EIP3009, BUILD_PERMIT2, OWNER, OWNER_KEY } from "../fixtures.ts";

describe("signing the served typed data (spec §12 Signing)", () => {
  for (const [name, b] of [
    ["EIP-3009", BUILD_EIP3009],
    ["Permit2", BUILD_PERMIT2],
  ] as const) {
    test(`${name}: a local key signs it and the signature recovers to the owner`, async () => {
      const td = toViemTypedData(b.typedData as JsonTypedData);
      const signature = await privateKeyToAccount(OWNER_KEY).signTypedData(td as never);
      expect(signature).toMatch(/^0x[0-9a-f]{130}$/);
      expect(await recoverTypedDataAddress({ ...td, signature } as never)).toBe(OWNER);
    });
  }
  test("uint fields become bigints, nested structs included; nothing else changes", () => {
    const td = toViemTypedData(BUILD_PERMIT2.typedData as JsonTypedData) as unknown as {
      message: {
        nonce: bigint;
        permitted: { amount: bigint };
        witness: { outcome: bigint; salt: string };
      };
    };
    expect(typeof td.message.nonce).toBe("bigint");
    expect(td.message.permitted.amount).toBe(63_035_661n);
    expect(typeof td.message.witness.outcome).toBe("bigint");
    expect(td.message.witness.salt).toBe(`0x${"5a".repeat(32)}`);
    const e = toViemTypedData(BUILD_EIP3009.typedData as JsonTypedData) as unknown as {
      domain: { chainId: number };
    };
    expect(e.domain.chainId).toBe(31337);
  });
});
