// The transaction that Safe's app makes of a file, and the three hashes that the app and a hardware wallet show for it.
//
// A signer signs what is queued in the Safe, not the file: whoever puts the file into the app may queue other calls. So
// launch:read works out the hash that must appear, and every signer compares it in the app and on the device (audit of
// 2026-12-23, N1).
//
// How the app does it, from its source code (read on 2026-12-23):
// - safe-wallet-monorepo, apps/tx-builder, store/transactionsContext.tsx: `sdk.txs.send` gets the calls in the file's order.
// - apps/web, SafeAppsTx/ReviewSafeAppsTx.tsx: one call goes to `createTx` as it is; more go to `createMultiSendCallOnlyTx`.
// - safe-core-sdk, protocol-kit, Safe.ts and utils/transactions/utils.ts: more calls become `multiSend(bytes)` of
//   MultiSendCallOnly in the Safe's own version, a delegate call with the value 0. The gas fields are 0 from 1.3.0 on.
// - apps/web, hooks/coreSDK/safeCoreSDK.ts: for a Safe 1.3.0 with Safe's canonical implementation the app takes the canonical
//   MultiSendCallOnly, although safe-deployments names the "eip155" one first for this chain. Both are printed.
import {
  type Address,
  concat,
  createPublicClient,
  encodeFunctionData,
  encodePacked,
  type Hex,
  hashDomain,
  hashStruct,
  hashTypedData,
  http,
  parseAbi,
  size,
  zeroAddress,
} from "viem";
import { CHAIN_ID, checkChain } from "./chain.ts";
import { paced } from "./pace.ts";
import type { Transaction } from "./words.ts";

/** MultiSendCallOnly by the Safe's version, from safe-deployments. The way of the app comes first. */
export const MULTI_SENDS = {
  "1.5.0": [
    { name: "MultiSendCallOnly 1.5.0", address: "0xA83c336B20401Af773B6219BA5027174338D1836" },
  ],
  "1.4.1": [
    { name: "MultiSendCallOnly 1.4.1", address: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2" },
  ],
  "1.3.0": [
    {
      name: "MultiSendCallOnly 1.3.0, canonical",
      address: "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D",
    },
    {
      name: "MultiSendCallOnly 1.3.0, eip155",
      address: "0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B",
    },
  ],
} as const satisfies Record<string, readonly { name: string; address: Address }[]>;
export type SafeVersion = keyof typeof MULTI_SENDS;
export const SAFE_VERSIONS = Object.keys(MULTI_SENDS) as SafeVersion[];
/** A version as `VERSION()` gives it. */
export function safeVersion(text: string): SafeVersion {
  const version = SAFE_VERSIONS.find((v) => v === text);
  if (!version) throw new Error("the Safe has a version that this tool does not know");
  return version;
}

/** What differs between the transactions of a Safe here: no value and no gas fields. */
export type SafeTx = { to: Address; data: Hex; operation: 0 | 1 };
export type Encoding = { through: string | null; tx: SafeTx };

function multiSend(calls: readonly Transaction[]): Hex {
  const packed = calls.map(({ to, data }) =>
    encodePacked(
      ["uint8", "address", "uint256", "uint256", "bytes"],
      [0, to, 0n, BigInt(size(data)), data],
    ),
  );
  return encodeFunctionData({
    abi: parseAbi(["function multiSend(bytes transactions) payable"]),
    functionName: "multiSend",
    args: [concat(packed)],
  });
}

/** Every transaction that the app can make of these calls, the usual one first. Without a version: those of every version. */
export function encodings(
  calls: readonly Transaction[],
  version: SafeVersion | null,
): [Encoding, ...Encoding[]] {
  const [first, ...more] = calls;
  if (!first) throw new Error("there is no call");
  if (more.length === 0)
    return [{ through: null, tx: { to: first.to, data: first.data, operation: 0 } }];
  const data = multiSend(calls);
  const all = (version ? [version] : SAFE_VERSIONS).flatMap((v) =>
    MULTI_SENDS[v].map(
      ({ name, address }): Encoding => ({
        through: `${name} (${address})`,
        tx: { to: address, data, operation: 1 },
      }),
    ),
  );
  return all as [Encoding, ...Encoding[]];
}

const TYPES = {
  EIP712Domain: [
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ],
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;
export type SafeHashes = { safeTxHash: Hex; domainHash: Hex; messageHash: Hex };
export function safeHashes(
  safe: Address,
  { to, data, operation }: SafeTx,
  nonce: bigint,
): SafeHashes {
  const domain = { chainId: BigInt(CHAIN_ID), verifyingContract: safe };
  const message = {
    ...{ to, value: 0n, data, operation, safeTxGas: 0n, baseGas: 0n, gasPrice: 0n },
    ...{ gasToken: zeroAddress, refundReceiver: zeroAddress, nonce },
  };
  const [types, primaryType] = [TYPES, "SafeTx" as const];
  return {
    safeTxHash: hashTypedData({ domain, types, primaryType, message }),
    domainHash: hashDomain({ domain, types }),
    messageHash: hashStruct({ data: message, types, primaryType }),
  };
}

/** What the app and the device have to show, for a person who compares. */
export function hashLines(
  safe: Address,
  calls: readonly Transaction[],
  nonce: bigint,
  version: SafeVersion | null,
): string[] {
  const all = encodings(calls, version);
  return all.flatMap(({ through, tx }, i) => {
    const { safeTxHash, domainHash, messageHash } = safeHashes(safe, tx, nonce);
    const how = through ? `${calls.length} calls through ${through}` : "one call";
    return [
      `${(i === 0 ? "nonce" : "or").padEnd(16)}${nonce}, ${how}`,
      `safeTxHash      ${safeTxHash}`,
      `domain hash     ${domainHash}`,
      `message hash    ${messageHash}`,
    ];
  });
}

const safeAbi = parseAbi([
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
]);
type Reader = Pick<ReturnType<typeof createPublicClient>, "readContract">;
export async function readSafe(
  client: Reader,
  safe: Address,
): Promise<{ nonce: bigint; version: SafeVersion }> {
  const read = { address: safe, abi: safeAbi } as const;
  const [nonce, version] = await Promise.all([
    client.readContract({ ...read, functionName: "nonce" }),
    client.readContract({ ...read, functionName: "VERSION" }),
  ]);
  return { nonce, version: safeVersion(version) };
}
/** The same through an RPC. */
export async function askSafe(url: string, safe: Address): ReturnType<typeof readSafe> {
  const client = createPublicClient({ transport: http(paced(url)) });
  await checkChain(client);
  return readSafe(client, safe);
}
