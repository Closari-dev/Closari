// Part of the morning routine (infra/runbook-host.md): is the feed of a stock silent since before 15:45 ET of the last session? If it stays so,
// the day ends as STALE, and somebody who sees that early can trade on it. A feed that is merely quiet looks the same: it writes when
// the price is 0.5% away from its last round, or 24 hours after it. So this says what to compare, and a person decides.
//
//   RPC_URL=<rpc> bun run apps/keeper/scripts/feed-silence.ts [NVDA TSLA PLTR]
import { calendar, steps } from "@closari/core";
import { safeErrorText } from "@closari/service";
import { type Address, createPublicClient, http, parseAbi } from "viem";
import ASSETS from "../../../contracts/config/assets.4663.json";

/** A close settles from a round of the last 24 hours and 15 minutes: so one from before 15:45 ET is too old at the next day's bell. */
const BEFORE_BELL_S = 900;
const STEP = 0.005;

export type Silence = {
  silent: boolean;
  line: string;
};
const et = (t: number) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(t * 1_000));

/** The session that people can trade towards at `now`, or null when none opens in the next days. */
export function nextSession(now: number): calendar.Session | null {
  const day = (t: number) => new Date(t * 1_000).toISOString().slice(0, 10);
  const sessions = calendar.sessionsBetween(day(now - 86_400), day(now + 6 * 86_400));
  return sessions.find((s) => s.openTs > now) ?? null;
}

export function silenceOf(
  ticker: string,
  round: { answer: bigint; updatedAt: number },
  now: number,
): Silence {
  const next = nextSession(now);
  if (!next) throw new Error("no session in the next days");
  const since = steps.bellBefore(next.dayId) - BEFORE_BELL_S;
  const silent = round.updatedAt < since;
  const price = Number(round.answer) / 1e8;
  const at = `${ticker}: last round ${et(round.updatedAt)} ET, ${price.toFixed(2)}`;
  if (!silent) return { silent, line: `ok      ${at}` };
  const [low, high] = [price * (1 - STEP), price * (1 + STEP)].map((x) => x.toFixed(2));
  return {
    silent,
    line: `SILENT  ${at}. Nothing since ${et(since)} ET. Is the stock's price now below ${low} or above ${high}? Then the feed has stopped`,
  };
}

if (import.meta.main) {
  const url = process.env.RPC_URL;
  if (!url) {
    console.error("RPC_URL is not set");
    process.exit(2);
  }
  const client = createPublicClient({ transport: http(url) });
  const abi = parseAbi([
    "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  ]);
  const assets = ASSETS.assets as Record<string, { clFeed: string } | undefined>;
  const tickers = process.argv.length > 2 ? process.argv.slice(2) : ["NVDA", "TSLA", "PLTR"];
  const now = Math.floor(Date.now() / 1_000);
  let bad = 0;
  for (const t of tickers)
    try {
      const feed = assets[t]?.clFeed;
      if (!feed) {
        console.log(`FAILED  ${t}: not in contracts/config/assets.4663.json`);
        bad++;
        continue;
      }
      const [, answer, , updatedAt] = await client.readContract({
        address: feed as Address,
        abi,
        functionName: "latestRoundData",
      });
      const { silent, line } = silenceOf(t, { answer, updatedAt: Number(updatedAt) }, now);
      console.log(line);
      if (silent) bad++;
    } catch (e) {
      // Never the URL: it can hold a key.
      console.log(`FAILED  ${t}: ${safeErrorText(e)}`);
      bad++;
    }
  process.exit(bad ? 1 : 0);
}
