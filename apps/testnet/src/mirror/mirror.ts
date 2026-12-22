// The price mirror: copies every new round of the real Chainlink feeds (chain 4663, read only) to the stand-in feeds of
// the test network, so that the keeper settles there exactly as it will on the real chain.
import { type AlertSink, type Logger, safeErrorText } from "@closari/service";
import {
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  parseAbi,
  type WalletClient,
} from "viem";
import { OwnError, WrongChainError } from "../chain.ts";
import { CHAIN_ID } from "../config.ts";
import { latestOf, missingRounds, type Reader, type Round, type Write } from "./rounds.ts";

export const SOURCE_CHAIN_ID = 4663;
/** Silence of a real feed (or of its RPC) after which the mirror raises its alert. */
export const SILENT_SECONDS = 300;
/** A write stores one round in the stand-in; this is several times what it needs. */
const PUSH_GAS = 300_000n;
/** Below this the key is about to run dry: about a thousand writes at 1 gwei. */
const LOW_WEI = 200_000_000_000_000_000n;

const pushAbi = parseAbi([
  "function push(int256 answer, uint256 updatedAt) returns (uint80 roundId)",
]);

export type MirrorFeed = { ticker: string; real: Address; mock: Address };
export type MirrorDeps = {
  /** Chain 4663. Only ever read. */
  source: Reader & Pick<PublicClient, "getChainId">;
  local: Pick<
    PublicClient,
    | "readContract"
    | "getChainId"
    | "getBlock"
    | "getBalance"
    | "getTransactionCount"
    | "waitForTransactionReceipt"
  >;
  wallet: WalletClient;
  account: PrivateKeyAccount;
  feeds: readonly MirrorFeed[];
  log: Logger;
  alerts: Pick<AlertSink, "raise" | "resolve">;
  /** Wall clock, unix seconds. */
  clock: () => number;
};
/** `ok`: every real feed answered and everything it had to say was written. */
export type PassResult = { ok: boolean; written: number };

export class PriceMirror {
  /** When each feed was last read whole. */
  private readonly heard = new Map<string, number>();
  /** Feeds whose price on this chain the mirror never set: filled once, when its key has not sent anything yet. */
  private fresh: Set<string> | null = null;

  constructor(private readonly d: MirrorDeps) {
    for (const f of d.feeds) this.heard.set(f.ticker, d.clock());
  }

  /** One pass. A feed that does not answer gets nothing written and does not hold up the others. Never throws. */
  async pass(): Promise<PassResult> {
    const { d } = this;
    let written = 0;
    const silent = new Set(d.feeds.map((f) => f.ticker));
    try {
      const lists = await this.read(silent);
      written = await this.write(lists, silent);
    } catch (e) {
      d.log("warn", "price mirror pass failed", { error: textOf(e) });
      for (const f of d.feeds) silent.add(f.ticker);
    }
    const now = d.clock();
    for (const f of d.feeds) if (!silent.has(f.ticker)) this.heard.set(f.ticker, now);
    const late = d.feeds
      .map((f) => f.ticker)
      .filter((t) => now - (this.heard.get(t) as number) >= SILENT_SECONDS);
    if (late.length)
      d.alerts.raise(
        "priceMirrorSilent",
        null,
        "real prices have not reached the test network for 5 minutes; its prices stand still",
        { tickers: late },
      );
    else if (silent.size === 0) d.alerts.resolve("priceMirrorSilent", null);
    return { ok: silent.size === 0, written };
  }

  /** What each feed is missing. Tickers whose real feed answered in full leave `silent`. */
  private async read(silent: Set<string>): Promise<{ feed: MirrorFeed; writes: Write[] }[]> {
    const { d } = this;
    if ((await d.local.getChainId()) !== CHAIN_ID) throw new WrongChainError();
    const now = Number((await d.local.getBlock()).timestamp);
    if (this.fresh === null) {
      const sent = await d.local.getTransactionCount({ address: d.account.address });
      this.fresh = new Set(sent === 0 ? d.feeds.map((f) => f.ticker) : []);
    }
    const fresh = this.fresh;
    // One request: the calls of one moment travel together.
    const [chain, ...latest] = await Promise.allSettled([
      d.source.getChainId(),
      ...d.feeds.map((f) => latestOf(d.source, f.real)),
    ]);
    if (chain.status === "rejected") throw chain.reason;
    if (chain.value !== SOURCE_CHAIN_ID)
      throw new OwnError(`SOURCE_RPC_URL is on chain ${chain.value}, not ${SOURCE_CHAIN_ID}`);
    const out: { feed: MirrorFeed; writes: Write[] }[] = [];
    await Promise.all(
      d.feeds.map(async (feed, i) => {
        try {
          const real = latest[i] as PromiseSettledResult<Round>;
          if (real.status === "rejected") throw real.reason;
          if (real.value.updatedAt === 0) throw new OwnError("no round");
          const mock = await latestOf(d.local, feed.mock);
          const start = fresh.has(feed.ticker);
          const writes = await missingRounds(d.source, feed.real, real.value, mock, now, start);
          if (writes.length === 0 && mock.answer === real.value.answer) fresh.delete(feed.ticker);
          out.push({ feed, writes });
          silent.delete(feed.ticker);
        } catch (e) {
          d.log("warn", "real feed not read", { ticker: feed.ticker, error: textOf(e) });
        }
      }),
    );
    return out;
  }

  private async write(
    lists: { feed: MirrorFeed; writes: Write[] }[],
    silent: Set<string>,
  ): Promise<number> {
    const { d } = this;
    const todo = lists.filter((l) => l.writes.length > 0);
    if (todo.length === 0) return 0;
    const address = d.account.address;
    const [latest, pending, balance] = await Promise.all([
      d.local.getTransactionCount({ address, blockTag: "latest" }),
      d.local.getTransactionCount({ address, blockTag: "pending" }),
      d.local.getBalance({ address }),
    ]);
    // Rounds of an earlier pass still wait for a block: written again now, they would be there twice.
    if (pending !== latest) throw new OwnError("earlier writes are still waiting for a block");
    if (balance < LOW_WEI)
      d.alerts.raise("priceMirrorLow", null, "the price mirror's key has little test ETH left", {
        address,
      });
    let nonce = latest;
    let written = 0;
    for (const { feed, writes } of todo) {
      try {
        const hashes: Hex[] = [];
        for (const w of writes) {
          // Before every write: this key and this code never write to a chain other than anvil's.
          if ((await d.local.getChainId()) !== CHAIN_ID) throw new WrongChainError();
          hashes.push(
            await d.wallet.writeContract({
              account: d.account,
              chain: d.wallet.chain,
              address: feed.mock,
              abi: pushAbi,
              functionName: "push",
              args: [w.answer, BigInt(w.updatedAt)],
              gas: PUSH_GAS,
              nonce: nonce++,
            }),
          );
        }
        for (const hash of hashes) {
          const r = await d.local.waitForTransactionReceipt({ hash, timeout: 60_000 });
          if (r.status !== "success") throw new OwnError("a write reverted");
          written += 1;
        }
        this.fresh?.delete(feed.ticker);
        const last = writes.at(-1) as Write;
        d.log("info", "real rounds copied", {
          ticker: feed.ticker,
          rounds: writes.length,
          answer: last.answer,
          updatedAt: last.updatedAt,
        });
      } catch (e) {
        // The nonces after a failed send are unknown: leave the other feeds to the next pass.
        for (const l of todo) silent.add(l.feed.ticker);
        d.log("warn", "price mirror write failed", { ticker: feed.ticker, error: textOf(e) });
        break;
      }
    }
    return written;
  }
}

const textOf = (e: unknown): string => (e instanceof OwnError ? e.message : safeErrorText(e));
