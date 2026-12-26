// Whether the chain runs on real time (packages/service/src/clock.ts), looked at every few seconds and on a loop of its own:
// trading hours and the close go by the chain's clock, and the guardian has to hear at once when it is late.
import { toAddress } from "@closari/db";
import {
  boundaryPassed,
  CLOCK_OFF_S,
  LATE_S,
  LIVE_CHAIN_ID,
  type RealClock,
  secondsLate,
  VERY_LATE_S,
} from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { Address, PublicClient } from "viem";
import type { Finding, IndexerCtx, Job } from "../context.ts";
import { MonitorRun } from "./monitor.ts";

const iso = (s: number) => new Date(s * 1_000).toISOString();

/** `open`: the markets on which people can still trade by the chain's clock. */
export function lateFinding(block: number, real: number, open: Address[]): Finding | null {
  const late = secondsLate(block, real);
  if (late <= LATE_S) return null;
  const passed = boundaryPassed(block, real);
  const detail = { seconds: late, chainTime: iso(block), realTime: iso(real), markets: open };
  const is = `the newest block is ${late} seconds behind real time`;
  if (!passed && late < VERY_LATE_S)
    return { code: "chainLate", key: "chainLate", msg: is, detail };
  const why =
    passed === "open"
      ? "It covers the end of trading at 9:30 ET: on the chain people can still trade, and know the opening price. The guardian can void the open markets as long as the chain's time is before their halt."
      : passed === "close"
        ? "It covers the close: the settlement can take a round for the closing price that is older than the bell in real time, or come late."
        : "If it lasts until 9:30 ET, people can trade after the opening price is known. The guardian can void the open markets as long as the chain's time is before their halt.";
  return { code: "chainVeryLate", key: "chainVeryLate", msg: `${is}. ${why}`, detail };
}

export function clockFinding(offsetMs: number | null): Finding | null {
  const off = Math.round((offsetMs ?? 0) / 1_000);
  return Math.abs(off) > CLOCK_OFF_S
    ? {
        code: "serverClock",
        key: "serverClock",
        msg: `this server's clock is ${Math.abs(off)} seconds ${off > 0 ? "behind" : "ahead of"} real time`,
        detail: { seconds: off },
      }
    : null;
}

export function chainTimeJob(
  c: { client: PublicClient; client2?: PublicClient; alone?: PublicClient },
  clock: Pick<RealClock, "refresh" | "seconds" | "offsetMs">,
): Job {
  const timeOf = async (x: PublicClient | undefined) =>
    x ? Number((await x.getBlock()).timestamp) : null;
  return {
    name: "monitor.chainTime",
    everyMs: 5_000,
    ownLoop: true,
    async run(ix: IndexerCtx) {
      // The test network builds a block only when somebody sends something, and a local chain has a time of its own.
      if (ix.chainId !== LIVE_CHAIN_ID) return;
      await clock.refresh();
      let block = await timeOf(c.alone ?? c.client).catch(() => null);
      // One RPC that is late or silent says nothing about the chain: the newest block of both counts.
      if (block === null || secondsLate(block, clock.seconds()) > LATE_S) {
        const other = await timeOf(c.client2).catch(() => null);
        if (other !== null && (block === null || other > block)) block = other;
      }
      if (block === null) throw new Error("no RPC names its newest block");
      const real = clock.seconds();
      let open: Address[] = [];
      if (secondsLate(block, real) > LATE_S) {
        const rows = (await ix.db.execute(dsql`
          select address from markets where state = 0 and extract(epoch from halt_ts) > ${block}
          order by halt_ts, address limit 50`)) as unknown as { address: Buffer }[];
        open = rows.map((r) => toAddress(r.address));
      }
      const run = new MonitorRun(ix);
      await run.load();
      const f = lateFinding(block, real, open);
      await run.raiseAndSettle("chainLate", [f?.code === "chainLate" ? f : null]);
      await run.raiseAndSettle("chainVeryLate", [f?.code === "chainVeryLate" ? f : null]);
      await run.raiseAndSettle("serverClock", [clockFinding(clock.offsetMs)]);
    },
  };
}
