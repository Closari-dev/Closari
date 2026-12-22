import { marketFactoryAbi, stockTokenAllowListAbi } from "@closari/core";
import { type AlertSink, connect, type Logger } from "@closari/service";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  getAbiItem,
  http,
  type PublicClient,
} from "viem";
import { OwnError, WrongChainError } from "../chain.ts";
import { CHAIN_ID } from "../config.ts";
import { type MirrorConfig, REAL_FEEDS } from "./config.ts";
import { type MirrorFeed, PriceMirror } from "./mirror.ts";
import { feedAbi, latestOf } from "./rounds.ts";

/** Longest pause between two passes while the real side does not answer. */
const PAUSE_MAX_SECONDS = 120;

/** The next pause: the period, doubled with each failed pass in a row. */
export const pauseSeconds = (every: number, failures: number): number =>
  Math.max(every, Math.min(PAUSE_MAX_SECONDS, every * 2 ** Math.min(failures, 10)));

/** Read only. Calls made at one moment travel in one request; a failed one is tried again in the next pass. */
export function sourceClient(url: string): PublicClient {
  return createPublicClient({
    transport: http(url, { batch: { batchSize: 50, wait: 5 }, retryCount: 0, timeout: 10_000 }),
  }) as PublicClient;
}

/** Each listed token's stand-in feed (from the allow-list) beside the real proxy of the same ticker. */
export async function findFeeds(
  local: PublicClient,
  factory: Address,
  real: Readonly<Record<string, Address>> = REAL_FEEDS,
): Promise<MirrorFeed[]> {
  const allowList = await local.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "allowList",
  });
  const logs = await local.getLogs({
    address: allowList,
    event: getAbiItem({ abi: stockTokenAllowListAbi, name: "AssetSet" }),
    fromBlock: 0n,
  });
  const mocks = new Set(logs.flatMap((l) => (l.args.asset?.clFeed ? [l.args.asset.clFeed] : [])));
  const out: MirrorFeed[] = [];
  for (const mock of mocks) {
    const name = await local.readContract({
      address: mock,
      abi: feedAbi,
      functionName: "description",
    });
    // DeployLocal names them like the real ones.
    const ticker = /^RH(\w+) \/ USD$/.exec(name)?.[1];
    const feed = ticker ? real[ticker] : undefined;
    if (!ticker || !feed)
      throw new OwnError("a listed token has no real feed in the configuration");
    out.push({ ticker, real: feed, mock });
  }
  if (out.length === 0) throw new OwnError("the factory lists no token");
  return out;
}

export async function openMirror(
  cfg: MirrorConfig,
  o: {
    log: Logger;
    alerts: Pick<AlertSink, "raise" | "resolve">;
    clock?: () => number;
    real?: Readonly<Record<string, Address>>;
  },
): Promise<{ mirror: PriceMirror; feeds: MirrorFeed[]; address: Address }> {
  const c = await connect({ rpcUrl: cfg.rpcUrl, privateKey: cfg.privateKey, rpcBatchSize: 20 });
  if (c.chainId !== CHAIN_ID) throw new WrongChainError();
  const feeds = await findFeeds(c.client, cfg.factory, o.real);
  const mirror = new PriceMirror({
    source: sourceClient(cfg.sourceRpcUrl),
    local: c.client,
    wallet: createWalletClient({
      chain: c.client.chain,
      transport: http(cfg.rpcUrl),
      account: c.account,
    }),
    account: c.account,
    feeds,
    log: o.log,
    alerts: o.alerts,
    clock: o.clock ?? (() => Math.floor(Date.now() / 1_000)),
  });
  return { mirror, feeds, address: c.account.address };
}

/** `CLOSARI_LOCAL_PRICE8_<T>=<price>` lines for DeployLocal: the real prices of this moment, 8 decimals. */
export async function startPrices(source: PublicClient, tickers: readonly string[]) {
  const lines = await Promise.all(
    tickers.map(async (t) => {
      const feed = REAL_FEEDS[t];
      if (!feed) throw new OwnError(`no real feed for ${t}`);
      const r = await latestOf(source, feed);
      if (r.answer <= 0n) throw new OwnError(`the real feed of ${t} has no price`);
      return `CLOSARI_LOCAL_PRICE8_${t}=${r.answer}`;
    }),
  );
  return lines;
}
