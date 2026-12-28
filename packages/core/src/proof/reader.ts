// A ChainReader over a viem public client: proxy reads for levels 2 and 3, token state for level 3 (archive RPC).
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  ExecutionRevertedError,
  type PublicClient,
  parseAbi,
} from "viem";
import { iLMSRMarketAbi, iStockTokenAbi } from "../abi/index.ts";
import { KINDS, STATES, VOID_REASONS } from "../settlement/enums.ts";
import type { ChainReader, RoundData } from "./chainlink.ts";

const FEED_ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

const row = (r: readonly [bigint, bigint, bigint, bigint, bigint]): RoundData => ({
  roundId: r[0],
  answer: r[1],
  startedAt: Number(r[2]),
  updatedAt: Number(r[3]),
});

/** The patterns below read only the start of each text. A node can answer with a page of any length, and what real nodes
 *  send names the failure within the opening few hundred characters. */
const READ = 2_000;
/** String(): a node's "message" is typed as text but can be anything. */
const cut = (t: string | undefined): string => String(t ?? "").slice(0, READ);

/** Out of gas or a gas cap: viem files "gas required exceeds allowance" under ExecutionRevertedError, and some nodes
 *  answer an eth_call that hit their gas cap with an internal error, which viem reads as a contract revert. Neither is
 *  the contract's answer. */
const GAS =
  /gas required exceeds|out of gas|gas limit|exceeds (the )?(block )?gas|intrinsic gas|gas cap|insufficient gas/i;
/** Node-state and node-health failures: a second guard behind the positive rule below. viem files every JSON-RPC
 *  internal error (-32603) of an eth_call as a ContractFunctionRevertedError carrying the node's message as its
 *  reason, so these must never read as the contract's answer (an absent round). */
const NODE =
  /missing trie node|unknown block|historical state|no state|state (is )?(not available|unavailable)|pruned|deadline exceeded|proof window|timed? ?out|rate limit|too many requests|try again later/i;
/** "header … not found" or "block … not found" on one line. As a pattern of its own it would search the rest of the line
 *  again for every "block" in it. */
const notFound = (t: string): boolean =>
  t.split(/[\n\r\u2028\u2029]/).some((line) => {
    const at = line.search(/header |block /i);
    return at >= 0 && /not found/i.test(line.slice(at));
  });
const REVERT = /revert/i;
/** Each part is cut by itself, so a long one hides nothing in the next. The reason is a part too: whatever REVERT reads
 *  below, GAS and NODE read as well. */
const textOf = (x: unknown): string => {
  if (!(x instanceof BaseError)) return x instanceof Error ? cut(x.message) : "";
  const reason = x instanceof ContractFunctionRevertedError ? `\n${cut(x.reason)}` : "";
  return `${cut(x.shortMessage)} ${cut(x.details)}${reason}`;
};
const nodeFailure = (x: unknown): boolean => {
  const t = textOf(x);
  return GAS.test(t) || NODE.test(t) || notFound(t);
};

/** The contract's own revert, positively: non-empty revert data (raw or decoded), or a reason that says it reverted
 *  ("execution reverted", as a node answers a revert without data). The error's own message is not read: viem writes
 *  "reverted" into every ContractFunctionRevertedError, node failures included. */
const contractAnswer = (x: ContractFunctionRevertedError): boolean =>
  (x.raw !== undefined && x.raw !== "0x" && x.raw.length > 2) ||
  x.data !== undefined ||
  REVERT.test(cut(x.reason));

/** viem makes an ExecutionRevertedError by looking through the node's whole text. When that text is longer than what is
 *  read here, it counts only if the part that is read says "revert". */
const revertRead = (x: ExecutionRevertedError): boolean =>
  (x.details ?? "").length <= READ || REVERT.test(cut(x.details));

/** A contract revert or an empty return: the round is absent. Only a ContractFunctionZeroDataError, an
 *  ExecutionRevertedError anywhere in the cause chain, or a ContractFunctionRevertedError with revert data or a revert
 *  reason counts. Anything else (a transport error, a rate limit, any other node message such as "header not found",
 *  a call that ran out of gas or hit the node's gas cap) is not: the caller rethrows it. The gas and node patterns
 *  are a second guard over the whole chain. */
export function isRevert(e: unknown): boolean {
  if (!(e instanceof BaseError)) return false;
  if (e.walk(nodeFailure) !== null) return false;
  return (
    e.walk(
      (x) =>
        (x instanceof ContractFunctionRevertedError && contractAnswer(x)) ||
        x instanceof ContractFunctionZeroDataError ||
        (x instanceof ExecutionRevertedError && revertRead(x)),
    ) !== null
  );
}

/** Feed reads answer null only for a revert and rethrow every other error (the ChainReader contract). */
export function viemChainReader(client: PublicClient, archive: boolean): ChainReader {
  const token = <T>(address: Address, functionName: string, blockNumber: bigint) =>
    client.readContract({
      address,
      abi: iStockTokenAbi,
      functionName,
      blockNumber,
    } as never) as Promise<T>;
  return {
    archive,
    async getRoundData(feed, roundId, block) {
      try {
        return row(
          await client.readContract({
            address: feed,
            abi: FEED_ABI,
            functionName: "getRoundData",
            args: [roundId],
            blockNumber: block,
          }),
        );
      } catch (e) {
        if (isRevert(e)) return null;
        throw e;
      }
    },
    async latestRoundData(feed, block) {
      try {
        return row(
          await client.readContract({
            address: feed,
            abi: FEED_ABI,
            functionName: "latestRoundData",
            blockNumber: block,
          }),
        );
      } catch (e) {
        if (isRevert(e)) return null;
        throw e;
      }
    },
    async tokenState(address, block) {
      const [uiMultiplier, newUIMultiplier, effectiveAt, oraclePaused] = await Promise.all([
        token<bigint>(address, "uiMultiplier", block),
        token<bigint>(address, "newUIMultiplier", block),
        token<bigint>(address, "effectiveAt", block),
        token<boolean>(address, "oraclePaused", block),
      ]);
      return { uiMultiplier, newUIMultiplier, effectiveAt, oraclePaused };
    },
    async marketState(address, block) {
      const at = { address, abi: iLMSRMarketAbi, blockNumber: block } as const;
      try {
        const [c, state, [winner, voidReason]] = await Promise.all([
          client.readContract({ ...at, functionName: "config" }),
          client.readContract({ ...at, functionName: "state" }),
          client.readContract({ ...at, functionName: "finalInfo" }),
        ]);
        const kind = KINDS[c.kind];
        const stateName = STATES[state];
        const reason = VOID_REASONS[voidReason];
        if (!kind || !stateName || !reason) return null;
        return {
          ...{ token: c.token, dayId: c.dayId, kind, edges8: [...c.edges] },
          ...{ state: stateName, winner, voidReason: reason },
        };
      } catch (e) {
        if (isRevert(e)) return null;
        throw e;
      }
    },
    blockNumber: () => client.getBlockNumber({ cacheTime: 0 }),
  };
}
