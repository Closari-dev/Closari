// Reads, from Pyth core on 4663, the trust anchors the offline verifier needs and pins them in
// src/proof/guardian-sets.json (public data): the Wormhole contract Pyth verifies VAAs with, its current guardian
// set, Pyth's validDataSources(), and the quorum rule that Wormhole contract applies. Pyth's own receiver need not
// use Wormhole core's 2/3 rule (on chain 1 it takes a majority), so the rule is measured: eth_call with a state
// override that installs throwaway guardian keys, counting the signatures parseAndVerifyVM needs.
// Usage: RPC_4663=<url> bun run --cwd packages/core guardians
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  concat,
  createPublicClient,
  encodeAbiParameters,
  getAddress,
  type Hex,
  http,
  keccak256,
  numberToHex,
  type PublicClient,
  pad,
  parseAbi,
  toHex,
} from "viem";
import { privateKeyToAddress, sign } from "viem/accounts";
import {
  type PinnedSet,
  pinnedFileErrors,
  type QuorumRule,
  quorum,
} from "../src/proof/guardians.ts";

export const PYTH_CORE_4663: Address = "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a";

const PYTH = parseAbi([
  "function wormhole() view returns (address)",
  "function validDataSources() view returns ((uint16 chainId, bytes32 emitterAddress)[])",
]);
const WH = parseAbi([
  "function getCurrentGuardianSetIndex() view returns (uint32)",
  "function getGuardianSet(uint32 index) view returns ((address[] keys, uint32 expirationTime))",
  "function parseAndVerifyVM(bytes encodedVM) view returns ((uint8 version, uint32 timestamp, uint32 nonce, uint16 emitterChainId, bytes32 emitterAddress, uint64 sequence, uint8 consistencyLevel, bytes payload, uint32 guardianSetIndex, (bytes32 r, bytes32 s, uint8 v, uint8 guardianIndex)[] signatures, bytes32 hash) vm, bool valid, string reason)",
]);
/** Wormhole's State: Provider (2 slots), then mapping(uint32 => GuardianSet) guardianSets at slot 2. */
const GUARDIAN_SETS_SLOT = 2n;
const PROBE_SIZES = [7, 19];

const u = (n: number, bytes: number): Hex => numberToHex(n, { size: bytes });

/** The minimum number of signatures parseAndVerifyVM accepts from a set of `n` throwaway guardians installed at
 *  `index` by state override; null when the override does not take (a different storage layout). */
async function minSignatures(
  client: PublicClient,
  wormhole: Address,
  index: number,
  n: number,
): Promise<number | null> {
  const keys = Array.from({ length: n }, (_, i) => keccak256(toHex(`closari-quorum-probe:${i}`)));
  const lenSlot = keccak256(
    encodeAbiParameters([{ type: "uint32" }, { type: "uint256" }], [index, GUARDIAN_SETS_SLOT]),
  );
  const first = BigInt(keccak256(lenSlot));
  const stateDiff = [
    { slot: lenSlot, value: pad(toHex(n)) },
    ...keys.map((k, i) => ({
      slot: numberToHex(first + BigInt(i), { size: 32 }),
      value: pad(privateKeyToAddress(k)),
    })),
  ];
  const body = concat([u(1, 4), u(0, 4), u(26, 2), pad("0x01"), u(1, 8), u(0, 1), toHex("probe")]);
  const digest = keccak256(keccak256(body));
  const sigs: Hex[] = [];
  for (const [i, k] of keys.entries()) {
    const s = await sign({ hash: digest, privateKey: k, to: "object" });
    sigs.push(concat([u(i, 1), s.r, s.s, u(s.yParity ?? 0, 1)]));
  }
  for (let k = 1; k <= n; k++) {
    const vaa = concat([u(1, 1), u(index, 4), u(k, 1), ...sigs.slice(0, k), body]);
    const [, valid] = await client.readContract({
      address: wormhole,
      abi: WH,
      functionName: "parseAndVerifyVM",
      args: [vaa],
      stateOverride: [{ address: wormhole, stateDiff }],
    });
    if (valid) return k;
  }
  return null;
}

/** Which rule the Wormhole contract applies; throws if the storage layout differs or no rule fits. */
async function measureQuorum(
  client: PublicClient,
  wormhole: Address,
  index: number,
  keys: readonly Address[],
): Promise<{ rule: QuorumRule; measured: Record<number, number> }> {
  const lenSlot = keccak256(
    encodeAbiParameters([{ type: "uint32" }, { type: "uint256" }], [index, GUARDIAN_SETS_SLOT]),
  );
  const len = await client.getStorageAt({ address: wormhole, slot: lenSlot });
  const key0 = await client.getStorageAt({ address: wormhole, slot: keccak256(lenSlot) });
  if (
    BigInt(len ?? "0x0") !== BigInt(keys.length) ||
    BigInt(key0 ?? "0x0") !== BigInt(keys[0] ?? 0)
  )
    throw new Error("the Wormhole contract's guardian-set storage is not at the expected slot");
  const measured: Record<number, number> = {};
  for (const n of [...new Set([keys.length, ...PROBE_SIZES])]) {
    const k = await minSignatures(client, wormhole, index, n);
    if (k === null) throw new Error(`no signature count was accepted for ${n} guardians`);
    measured[n] = k;
  }
  const rules: QuorumRule[] = ["two-thirds", "majority"];
  const rule = rules.find((r) =>
    Object.entries(measured).every(([n, k]) => quorum(Number(n), r) === k),
  );
  if (!rule) throw new Error(`quorum rule not recognised: ${JSON.stringify(measured)}`);
  return { rule, measured };
}

/** The current set and every index in `pinned`, each re-read (keys, count, expirationTime): a set that was current
 *  when pinned gains its expiry once it is superseded. An index the contract no longer holds is dropped. */
export async function readTrust(
  client: PublicClient,
  pyth: Address,
  pinned: readonly number[] = [],
) {
  const wormhole = await client.readContract({
    address: pyth,
    abi: PYTH,
    functionName: "wormhole",
  });
  const sources = await client.readContract({
    address: pyth,
    abi: PYTH,
    functionName: "validDataSources",
  });
  const index = await client.readContract({
    address: wormhole,
    abi: WH,
    functionName: "getCurrentGuardianSetIndex",
  });
  const set = await client.readContract({
    address: wormhole,
    abi: WH,
    functionName: "getGuardianSet",
    args: [index],
  });
  const keys = set.keys.map((k) => getAddress(k));
  const sets: Record<string, PinnedSet> = {};
  const dropped: number[] = [];
  for (const i of [...new Set([...pinned, index])].sort((a, b) => a - b)) {
    const g = await client.readContract({
      address: wormhole,
      abi: WH,
      functionName: "getGuardianSet",
      args: [i],
    });
    if (g.keys.length === 0) {
      dropped.push(i);
      continue;
    }
    const k = g.keys.map((x) => getAddress(x));
    sets[String(i)] = { keys: k, count: k.length, expirationTime: g.expirationTime };
  }
  let q: { rule: QuorumRule | null; measured: Record<number, number>; error?: string };
  try {
    q = await measureQuorum(client, wormhole, index, keys);
  } catch (e) {
    q = { rule: null, measured: {}, error: e instanceof Error ? e.message : String(e) };
  }
  return {
    wormhole: getAddress(wormhole),
    dataSources: sources.map((s) => ({
      chain: s.chainId,
      emitter: s.emitterAddress.toLowerCase(),
    })),
    index,
    keys,
    sets,
    dropped,
    quorum: q.rule,
    measured: q.measured,
    quorumError: q.error,
  };
}

if (import.meta.main) {
  const rpc = process.env.RPC_4663;
  if (!rpc) {
    console.error("RPC_4663 is required");
    process.exit(1);
  }
  const client = createPublicClient({ transport: http(rpc) }) as PublicClient;
  if ((await client.getChainId()) !== 4663) {
    console.error("RPC_4663 is not chain 4663");
    process.exit(1);
  }
  const path = join(import.meta.dir, "..", "src", "proof", "guardian-sets.json");
  const cur = JSON.parse(readFileSync(path, "utf8"));
  const t = await readTrust(client, PYTH_CORE_4663, Object.keys(cur.sets).map(Number));
  if (cur.wormhole !== null && cur.wormhole !== t.wormhole)
    console.warn(
      `WARNING: Pyth now uses Wormhole ${t.wormhole} (was ${cur.wormhole}); every set is re-read from it`,
    );
  if (t.dropped.length)
    console.warn(`WARNING: dropped guardian sets the contract does not hold: ${t.dropped}`);
  cur.wormhole = t.wormhole;
  cur.fetched = new Date().toISOString().slice(0, 10);
  cur.dataSources = t.dataSources;
  cur.quorum = t.quorum;
  cur.sets = t.sets;
  const errors = pinnedFileErrors(cur);
  if (errors.length) {
    console.error(`refusing to write guardian-sets.json: ${errors.join("; ")}`);
    process.exit(1);
  }
  writeFileSync(path, `${JSON.stringify(cur, null, 2)}\n`);
  if (t.quorum === null)
    console.warn(
      `WARNING: quorum not measured (${t.quorumError}); the verifier falls back to Wormhole's 2/3 rule`,
    );
  console.log(
    `wrote guardian sets ${Object.keys(t.sets).join(", ")} (current ${t.index}, ${t.keys.length} keys), ${t.dataSources.length} data source(s), quorum ${t.quorum} (measured ${JSON.stringify(t.measured)})`,
  );
  if (t.quorum === null) process.exit(2);
}
