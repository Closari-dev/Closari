// A chain for the collector: few, slow and counted calls. The archive RPC's quota is shared, and the public RPC answers
// 429 to bursts. No URL may leave this file: viem's errors carry it, so print safeErrorText(e) and nothing else.
import { iStockTokenAbi, safeErrorText, type settlement } from "@closari/core";
import {
  type Abi,
  type Address,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  multicall3Abi,
  type PublicClient,
  parseAbi,
  type Transport,
} from "viem";
import { type ChainInfo, ROBINHOOD } from "./chains.ts";
import { type Asset, type Chain, CollectError, type State } from "./collect.ts";

const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ATTEMPTS = 6;

const PROXY_ABI = parseAbi([
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80 roundId) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);
type RoundData = readonly [bigint, bigint, bigint, bigint, bigint];

export type Pace = {
  pauseMs: number;
  retryMs: number;
  maxCalls: number;
  log: (line: string) => void;
};
export type Rpc = { client: PublicClient; calls: () => number };

/** The HTTP status or JSON-RPC code of a failed call: numbers, so safe to print. */
function statusOf(e: unknown): string {
  const { status, code } = e as { status?: unknown; code?: unknown };
  const n = typeof status === "number" ? status : code;
  return typeof n === "number" ? ` (${n})` : "";
}

/** A client that waits after every call, tries a failed one again with growing waits, counts every attempt and stops at
 *  the limit. */
export function pacedRpc(name: string, url: string, pace: Pace): Rpc {
  let calls = 0;
  const transport: Transport = (options) => {
    const inner = http(url, { retryCount: 0, timeout: 30_000 })(options);
    const request = async (args: Parameters<typeof inner.request>[0]) => {
      for (let attempt = 1; ; attempt++) {
        if (calls >= pace.maxCalls)
          throw new CollectError(
            `the limit of ${pace.maxCalls} calls to the ${name} RPC is reached`,
          );
        calls += 1;
        try {
          const answer = await inner.request(args);
          await Bun.sleep(pace.pauseMs);
          return answer;
        } catch (e) {
          const why = `${name} RPC: ${safeErrorText(e)}${statusOf(e)}`;
          if (attempt === ATTEMPTS) throw new CollectError(`${why}, ${ATTEMPTS} times in a row`);
          const wait = pace.retryMs * 2 ** (attempt - 1);
          pace.log(`${why}, trying again in ${wait / 1_000} s`);
          await Bun.sleep(wait);
        }
      }
    };
    return { ...inner, request: request as typeof inner.request };
  };
  return { client: createPublicClient({ transport }), calls: () => calls };
}

type Call = { target: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

/** One eth_call for all of `calls`; null where the callee reverted. Any other failure throws: viem's own multicall action
 *  would report a failed request as reverted calls, and a round would look absent. */
async function aggregate(client: PublicClient, calls: Call[], block?: number): Promise<unknown[]> {
  const answers = await client.readContract({
    address: MULTICALL3,
    abi: multicall3Abi,
    functionName: "aggregate3",
    args: [
      calls.map(({ target, abi, functionName, args }) => ({
        target,
        allowFailure: true,
        callData: encodeFunctionData({ abi, functionName, args }),
      })),
    ],
    ...(block === undefined ? {} : { blockNumber: BigInt(block) }),
  });
  if (answers.length !== calls.length)
    throw new CollectError("the multicall answered another number");
  return calls.map(({ abi, functionName }, i) => {
    const a = answers[i];
    if (!a?.success) return null;
    return decodeFunctionResult({ abi, functionName, data: a.returnData });
  });
}

const TOKEN_READS = ["uiMultiplier", "newUIMultiplier", "effectiveAt", "oraclePaused"] as const;
const REGISTRY_ABI = parseAbi([
  "function getOracleParams(address token) view returns (uint256 multiplier, bool paused)",
]);

export async function checkChain({ client }: Rpc, name: string, wanted = ROBINHOOD.id) {
  const id = await client.getChainId();
  if (id !== wanted) throw new CollectError(`the ${name} RPC is on chain ${id}, not ${wanted}`);
}

/** What a stock token with a registry says, from its four reads and the proxy's. The token's announced change came with a
 *  later version of the chain: before it the token had a multiplier only, and no change could be announced. */
export function stateWithRegistry(
  ticker: string,
  block: number,
  own: readonly unknown[],
  latest: unknown,
): State {
  const [now, next, effectiveAt, params] = own as [
    bigint | null,
    bigint | null,
    bigint | null,
    readonly [bigint, boolean] | null,
  ];
  const fail = (what: string) => new CollectError(`${ticker}: ${what} in block ${block}`);
  if (!params) throw fail("the registry does not answer");
  if (latest === null) throw fail("latestRoundData does not answer");
  const [multiplier, oraclePaused] = params;
  const answered = [now, next, effectiveAt].filter((x) => x !== null).length;
  if (answered !== 0 && answered !== 3) throw fail("the token answers only in part");
  if (now !== null && now !== multiplier)
    throw fail("the token and the registry give two multipliers");
  const token = {
    uiMultiplier: multiplier,
    newUIMultiplier: next ?? multiplier,
    effectiveAt: effectiveAt ?? 0n,
    oraclePaused,
  };
  return { token, latest: (latest as RoundData)[0] };
}

/** `archive` null: no token states, and no reads of the past. */
export function viemChain(rpc: Rpc, archive: Rpc | null, info: ChainInfo = ROBINHOOD): Chain {
  const header = async (block: number | "latest") => {
    const b = await rpc.client.getBlock(
      block === "latest" ? { blockTag: "latest" } : { blockNumber: BigInt(block) },
    );
    return { ts: Number(b.timestamp), block: Number(b.number) };
  };
  const latestCall = (target: Address): Call => ({
    target,
    abi: PROXY_ABI,
    functionName: "latestRoundData",
  });
  const round = (r: RoundData): settlement.Round | null =>
    r[3] === 0n
      ? null
      : { roundId: r[0], answer: r[1], startedAt: Number(r[2]), updatedAt: Number(r[3]) };
  return {
    header,
    async latestRounds(feeds) {
      const answers = await aggregate(rpc.client, feeds.map(latestCall));
      return answers.map((a, i) => {
        if (a === null)
          throw new CollectError(`the proxy ${feeds[i]} does not answer latestRoundData`);
        return (a as RoundData)[0];
      });
    },
    async rounds(feed, ids) {
      const calls = ids.map((id) => ({
        target: feed,
        abi: PROXY_ABI,
        functionName: "getRoundData",
        args: [id],
      }));
      return (await aggregate(rpc.client, calls)).map((a) =>
        a === null ? null : round(a as RoundData),
      );
    },
    states: !archive
      ? null
      : info.registry !== null
        ? async (block, assets) => {
            const calls = assets.flatMap(({ token, feed }: Asset) => [
              ...TOKEN_READS.slice(0, 3).map((functionName) => ({
                target: token,
                abi: iStockTokenAbi as Abi,
                functionName,
              })),
              {
                target: info.registry as Address,
                abi: REGISTRY_ABI as Abi,
                functionName: "getOracleParams",
                args: [token],
              },
              latestCall(feed),
            ]);
            const answers = await aggregate(archive.client, calls, block);
            return assets.map(({ ticker }, i) =>
              stateWithRegistry(ticker, block, answers.slice(i * 5, i * 5 + 4), answers[i * 5 + 4]),
            );
          }
        : async (block, assets) => {
            const calls = assets.flatMap(({ token, feed }) => [
              ...TOKEN_READS.map((functionName) => ({
                target: token,
                abi: iStockTokenAbi as Abi,
                functionName,
              })),
              latestCall(feed),
            ]);
            const answers = await aggregate(archive.client, calls, block);
            return assets.map(({ ticker }, i) => {
              const own = answers.slice(i * 5, i * 5 + 5);
              const missing = own.indexOf(null);
              if (missing >= 0)
                throw new CollectError(
                  `${ticker}: ${TOKEN_READS[missing] ?? "latestRoundData"} does not answer in block ${block}`,
                );
              const [uiMultiplier, newUIMultiplier, effectiveAt] = own as bigint[];
              const token = {
                uiMultiplier: uiMultiplier as bigint,
                newUIMultiplier: newUIMultiplier as bigint,
                effectiveAt: effectiveAt as bigint,
                oraclePaused: own[3] as boolean,
              };
              return { token, latest: (own[4] as RoundData)[0] };
            });
          },
  };
}
