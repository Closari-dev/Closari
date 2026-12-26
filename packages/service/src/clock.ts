// Is the chain on time? Base builds each block 200 ms after its parent and leaves none out, so after a halt the chain can run on
// time that is over, and our contracts go by it: trading would end and the close would come late. To know that, real time has to be
// known apart from this server's own clock. The web servers in front of the RPCs name it in each answer (the HTTP Date header).
import { calendar } from "@closari/core";

/** The chain is late from so many seconds on. A block is up to one old, and an RPC some blocks behind. */
export const LATE_S = 10;
export const VERY_LATE_S = 60;
/** This server's clock is wrong from so many seconds on. */
export const CLOCK_OFF_S = 5;
/** Two sources that differ by more tell nothing. */
const DISAGREE_MS = 5_000;

/** How far real time is ahead of this server's clock, in ms, by one answer; null when it names no time. */
async function offsetAt(url: string, now: () => number): Promise<number | null> {
  const before = now();
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null);
  const date = Date.parse(r?.headers.get("date") ?? "");
  await r?.body?.cancel();
  // The header has whole seconds: half of one is its middle.
  return Number.isNaN(date) ? null : date + 500 - (before + now()) / 2;
}

export class RealClock {
  /** Null: not known, and then this server's clock is taken for right. */
  offsetMs: number | null = null;
  private at = Number.NEGATIVE_INFINITY;
  private asking: Promise<void> | null = null;

  constructor(
    private readonly o: { urls: readonly string[]; everyMs?: number; now?: () => number },
  ) {}

  private own(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Asks again when the last answer is old, at most once at a time. Never throws. */
  async refresh(): Promise<void> {
    if (this.own() - this.at < (this.o.everyMs ?? 300_000)) return;
    this.asking ??= this.ask().finally(() => {
      this.asking = null;
    });
    await this.asking;
  }

  private async ask(): Promise<void> {
    const all = await Promise.all(this.o.urls.map((u) => offsetAt(u, () => this.own())));
    const known = all.filter((x): x is number => x !== null).sort((a, b) => a - b);
    this.at = this.own();
    const [low, high] = [known[0], known.at(-1)];
    this.offsetMs =
      low === undefined || high === undefined || high - low > DISAGREE_MS ? null : (low + high) / 2;
  }

  /** Real time in unix seconds. */
  seconds(): number {
    return Math.floor((this.own() + (this.offsetMs ?? 0)) / 1_000);
  }
}

/** Seconds between the newest block and real time; at least 0. */
export const secondsLate = (blockTime: number, real: number): number =>
  Math.max(0, real - blockTime);

/** The end of trading (9:30 ET) or the close (16:00 ET, earlier on some days) that has come, or comes within a minute, and has not
 *  come on the chain. */
export function boundaryPassed(blockTime: number, real: number): "open" | "close" | null {
  const date = new Date(real * 1_000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const s = calendar.sessionFor(date);
  if (!s) return null;
  const covers = (t: number) => blockTime < t && t <= real + 60;
  return covers(s.openTs) ? "open" : covers(s.closeTs) ? "close" : null;
}
