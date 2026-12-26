import { iLMSRMarketAbi, lMSRMarketAbi } from "@closari/core";
import {
  type Address,
  decodeFunctionData,
  getAbiItem,
  type Hex,
  isAddressEqual,
  type Log,
  type PublicClient,
  parseAbi,
  parseEventLogs,
} from "viem";
import { type Intent, intentHash, PERMIT2 } from "./intent.ts";

/** The market's Trade event (owner, outcome and builder are indexed). */
export const TRADE_EVENT = getAbiItem({ abi: iLMSRMarketAbi, name: "Trade" });
const transferAbi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
/** How far before the relayer's reverted transaction the intent's execution is looked for. A relay is broadcast
 *  as soon as it is accepted, so the execution that beat it lies a few blocks back; the window only bounds the scan. */
export const SUPERSEDE_LOOKBACK_BLOCKS = 1_000n;

/** The logs of one transaction show this intent's signed buy: the market's Trade for (owner, outcome, shares,
 *  builder) as a buy, and USDC's pull of exactly maxTotal from the owner to the market (a signed buy pulls maxTotal
 *  and refunds the rest). A spent nonce alone is not enough: an owner can spend it without trading (Permit2
 *  `invalidateUnorderedNonces`, EIP-3009 `cancelAuthorization`, or an authorisation to another payee). */
export function isIntentExecution(t: Intent, usdg: Address, logs: Log[]): boolean {
  const traded = parseEventLogs({ abi: iLMSRMarketAbi, eventName: "Trade", logs }).some(
    (l) =>
      isAddressEqual(l.address, t.market) &&
      l.args.isBuy &&
      isAddressEqual(l.args.owner, t.owner) &&
      l.args.outcome === t.outcome &&
      l.args.shares === t.shares &&
      isAddressEqual(l.args.builder, t.builder),
  );
  if (!traded) return false;
  return parseEventLogs({ abi: transferAbi, eventName: "Transfer", logs }).some(
    (l) =>
      isAddressEqual(l.address, usdg) &&
      isAddressEqual(l.args.from, t.owner) &&
      isAddressEqual(l.args.to, t.market) &&
      l.args.value === t.maxTotal,
  );
}

const permit2Abi = parseAbi([
  "function nonceBitmap(address owner, uint256 wordPos) view returns (uint256)",
]);
const authAbi = parseAbi([
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

/** The intent's EIP-3009 authorisation or Permit2 nonce is spent (by a trade or a cancellation), optionally at a
 *  pinned block. Throws on an RPC failure or a revert (for example USDC's EIP-3009 facet removed). */
export async function nonceUsed(
  client: PublicClient,
  usdg: Address,
  r: { mode: "eip3009" | "permit2"; owner: Address; intentId: Hex },
  blockNumber?: bigint,
): Promise<boolean> {
  if (r.mode === "eip3009")
    return client.readContract({
      address: usdg,
      abi: authAbi,
      functionName: "authorizationState",
      args: [r.owner, r.intentId],
      blockNumber,
    });
  const nonce = BigInt(r.intentId);
  const bitmap = await client.readContract({
    address: PERMIT2,
    abi: permit2Abi,
    functionName: "nonceBitmap",
    args: [r.owner, nonce >> 8n],
    blockNumber,
  });
  return ((bitmap >> (nonce & 255n)) & 1n) === 1n;
}

/** Block timestamps are whole seconds set by the sequencer, and the relay row is written just after the relayer's
 *  simulation: a match may sit this many seconds before relays.created_at. */
export const SUPERSEDE_CLOCK_SKEW_SECONDS = 15;

/** The transaction input is a direct call of the market's buyWithAuthorization or buyWithPermit2 for the intent with
 *  this hash. A call through another contract cannot be decoded here and does not count. */
export function callsIntent(input: Hex, intentId: Hex): boolean {
  try {
    const d = decodeFunctionData({ abi: lMSRMarketAbi, data: input });
    if (d.functionName !== "buyWithAuthorization" && d.functionName !== "buyWithPermit2")
      return false;
    const t = d.args[0] as Intent;
    return intentHash(t).toLowerCase() === intentId.toLowerCase();
  } catch {
    return false;
  }
}
