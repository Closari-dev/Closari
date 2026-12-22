// A traded market that was never swept keeps the pool closed: every listing reverts SweepsPending (settlement spec C33).
// The snapshot looks at the last five sessions, and only at TOKENS when that is set, so an older one, or another
// token's, would block every new day without the keeper ever seeing it.
import { settlement } from "@closari/core";
import { type Contracts, limiter } from "@closari/service";
import type { Address, PublicClient } from "viem";
import { exchangeCalendarAbi, housePoolAbi, marketFactoryAbi } from "./abis.ts";
import { dayKey, type Snapshot } from "./snapshot.ts";
import { utcDay } from "./time.ts";

/** Days looked at in one tick, going back. */
export const SEARCH_DAYS = 10;
/** After a search that found nothing, the next one starts this many seconds later. */
const SEARCH_AGAIN = 3_600;
const ZERO = "0x0000000000000000000000000000000000000000";

export type OldDay = { token: Address; dayId: number; foundAt: number };
export type SearchCtx = {
  client: PublicClient;
  contracts: Contracts;
  /** Every token ever on the allow-list. */
  tokens: Address[];
  /** The day of START_BLOCK: nothing was listed before it. */
  earliest: () => Promise<number>;
  limit: number;
};

/** The pool counts more traded markets that are not swept than all the days have that are known. */
export const unexplained = (s: Snapshot): boolean => {
  const known = s.days.flatMap((d) => d.markets).filter((m) => m.live && m.traded).length;
  return s.pool.tradedLive > BigInt(known + s.pool.tradedElsewhere);
};

export class OldDays {
  /** By dayKey. The snapshot reads these days too, so the plan settles, expires and sweeps them like any other. */
  readonly found = new Map<string, OldDay>();
  /** The whole past was searched in vain. */
  notFound = false;
  private next: number | null = null;
  /** A day was found since the search last started from today. */
  private foundNew = false;
  private restAfter = 0;

  /** Looks at the next few days, going back from today, for as long as the pool's count is unexplained. */
  async search(s: Snapshot, ctx: SearchCtx): Promise<void> {
    if (!unexplained(s)) {
      this.next = null;
      this.notFound = false;
      this.foundNew = false;
      this.restAfter = 0;
      return;
    }
    if (s.now < this.restAfter) return;
    const from = this.next ?? utcDay(s.now);
    const earliest = await ctx.earliest();
    const gate = limiter(ctx.limit);
    const read = <T>(a: object) =>
      gate(
        () => ctx.client.readContract({ ...a, blockNumber: s.blockNumber } as never) as Promise<T>,
      );
    const days: number[] = [];
    for (let d = from; d >= earliest && days.length < SEARCH_DAYS; d--) days.push(d);
    await Promise.all(
      days.map(async (dayId) => {
        const { closeTs } = await read<{ closeTs: bigint }>({
          address: ctx.contracts.calendar,
          abi: exchangeCalendarAbi,
          functionName: "session",
          args: [dayId],
        });
        // A day that can still be settled in time is no old day.
        if (closeTs === 0n || s.now <= Number(closeTs) + settlement.SETTLE_WINDOW) return;
        await Promise.all(
          ctx.tokens.map(async (token) => {
            const { markets } = await read<{ markets: readonly Address[] }>({
              address: ctx.contracts.factory,
              abi: marketFactoryAbi,
              functionName: "dayInfo",
              args: [token, dayId],
            });
            const infos = await Promise.all(
              markets
                .filter((m) => m !== ZERO)
                .map((m) =>
                  read<readonly [bigint, bigint, bigint, boolean, boolean]>({
                    address: ctx.contracts.pool,
                    abi: housePoolAbi,
                    functionName: "marketInfo",
                    args: [m],
                  }),
                ),
            );
            const key = dayKey(token, dayId);
            if (!this.found.has(key) && infos.some(([, , , live, traded]) => live && traded)) {
              this.found.set(key, { token, dayId, foundAt: s.now });
              this.foundNew = true;
            }
          }),
        );
      }),
    );
    this.next = from - days.length;
    // It goes on behind a day that it found: the next snapshot has that one, and there can be another.
    if (this.next >= earliest) return;
    this.next = null;
    // In vain only when a whole round found nothing new. What it did find may be all that was missing.
    if (!this.foundNew) {
      this.notFound = true;
      this.restAfter = s.now + SEARCH_AGAIN;
    }
    this.foundNew = false;
  }

  /** Lets go of the days whose markets are all swept. */
  forget(s: Snapshot): void {
    for (const d of s.days)
      if (d.markets.every((m) => !m.live)) this.found.delete(dayKey(d.token, d.dayId));
  }
}
