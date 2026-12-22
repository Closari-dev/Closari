import { Lru } from "@closari/api/lru";

const DAY_MS = 86_400_000;
const CLIENTS_MAX = 100_000;

/** Transactions sent today (UTC), per visitor and over all: what a day can add to the chain's file on the host. */
export class DayCount {
  private day = -1;
  private all = 0;
  private by = new Lru<string, number>(CLIENTS_MAX);

  constructor(private readonly now: () => number) {}

  /** Counts one, or says whose limit is reached and counts nothing. */
  take(client: string, max: number, maxAll: number): "ok" | "client" | "all" {
    const d = Math.floor(this.now() / DAY_MS);
    if (d !== this.day) {
      this.day = d;
      this.all = 0;
      this.by = new Lru(CLIENTS_MAX);
    }
    const mine = this.by.get(client) ?? 0;
    if (mine >= max) return "client";
    if (this.all >= maxAll) return "all";
    this.by.set(client, mine + 1);
    this.all += 1;
    return "ok";
  }
}
