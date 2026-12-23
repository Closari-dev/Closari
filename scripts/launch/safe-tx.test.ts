// The hashes of a Safe's transaction, worked out a second time by hand from Safe.sol. scripts/test/e2e/setup.test.ts compares
// them with the real contracts of the three versions, and sends the transactions through the real MultiSendCallOnly.
import { describe, expect, test } from "bun:test";
import {
  type Address,
  concat,
  encodeAbiParameters,
  type Hex,
  keccak256,
  parseAbiParameters,
  zeroAddress,
} from "viem";
import {
  encodings,
  hashLines,
  MULTI_SENDS,
  SAFE_VERSIONS,
  safeHashes,
  safeVersion,
} from "./safe-tx.ts";
import { synthetic } from "./testing.ts";

const [SAFE, A, B] = [0x33, 0x44, 0x55].map(synthetic) as [Address, Address, Address];
const calls = [
  { to: A, data: "0x12345678" as Hex },
  { to: B, data: "0x" as Hex },
];
/** `DOMAIN_SEPARATOR_TYPEHASH` and `SAFE_TX_TYPEHASH` as they stand in Safe.sol. */
const DOMAIN = "0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218";
const SAFE_TX = "0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8";

test("the hashes are those of Safe.sol, for chain 4663 and without gas fields", () => {
  const tx = { to: A, data: "0x12345678", operation: 1 } as const;
  const domain = keccak256(
    encodeAbiParameters(parseAbiParameters("bytes32, uint256, address"), [DOMAIN, 4663n, SAFE]),
  );
  const message = keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        "bytes32, address, uint256, bytes32, uint8, uint256, uint256, uint256, address, address, uint256",
      ),
      [SAFE_TX, A, 0n, keccak256("0x12345678"), 1, 0n, 0n, 0n, zeroAddress, zeroAddress, 7n],
    ),
  );
  expect(safeHashes(SAFE, tx, 7n)).toEqual({
    domainHash: domain,
    messageHash: message,
    safeTxHash: keccak256(concat(["0x1901", domain, message])),
  });
});

describe("the way of the app", () => {
  test("sends one call as it is, whatever the version", () => {
    for (const version of [...SAFE_VERSIONS, null])
      expect(encodings(calls.slice(0, 1), version)).toEqual([
        { through: null, tx: { to: A, data: "0x12345678", operation: 0 } },
      ]);
    expect(() => encodings([], null)).toThrow("no call");
  });

  test("sends more calls as one delegate call to the contract of the Safe's version, in their order", () => {
    // multiSend(bytes): 0 for a call, the address, the value, the length and the data of each, without padding between them.
    const one = (to: Address, length: number, data: string) =>
      `00${to.slice(2).toLowerCase()}${"0".repeat(64)}${length.toString(16).padStart(64, "0")}${data}`;
    const packed = one(A, 4, "12345678") + one(B, 0, "");
    const [{ through, tx }] = encodings(calls, "1.4.1");
    expect(through).toContain("MultiSendCallOnly 1.4.1");
    expect(tx).toMatchObject({ to: MULTI_SENDS["1.4.1"][0].address, operation: 1 });
    expect(tx.data).toStartWith("0x8d80ff0a");
    const length = (packed.length / 2).toString(16).padStart(64, "0");
    expect(tx.data.slice(10)).toStartWith(`${"20".padStart(64, "0")}${length}${packed}`);
    expect(encodings([...calls].reverse(), "1.4.1")[0].tx.data).not.toBe(tx.data);
  });

  test("has one address for 1.5.0 and 1.4.1, and two for 1.3.0, and each is named", () => {
    expect(SAFE_VERSIONS.map((v) => encodings(calls, v).length)).toEqual([1, 1, 2]);
    expect(encodings(calls, null)).toHaveLength(4);
    const lines = hashLines(SAFE, calls, 2n, "1.3.0");
    expect(lines).toHaveLength(8);
    expect(lines[0]).toMatch(
      /^nonce {11}2, 2 calls through MultiSendCallOnly 1\.3\.0, canonical \(0x40A2/,
    );
    expect(lines[4]).toMatch(
      /^or {14}2, 2 calls through MultiSendCallOnly 1\.3\.0, eip155 \(0xA1da/,
    );
    expect(lines[1]).not.toBe(lines[5]);
  });

  test("is not known for another version of the Safe", () => {
    expect(safeVersion("1.4.1")).toBe("1.4.1");
    for (const other of ["1.2.0", "1.5.1", "", "toString"])
      expect(() => safeVersion(other)).toThrow("does not know");
  });
});
