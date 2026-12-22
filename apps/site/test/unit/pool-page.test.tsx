// The pool page as a visitor reads it (M9), one test per state, rendered to text.
import { describe, expect, test } from "bun:test";
import { poolCopy } from "@closari/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import PoolPage from "../../src/app/Pool.tsx";
import { PoolInfo } from "../../src/app/PoolPanels.tsx";
import type { Pool } from "../../src/live/api/types.ts";
import fixture from "../fixtures/api/pool.json" with { type: "json" };

const pool = (over: Partial<Pool> = {}): Pool => ({ ...(fixture.data as Pool), ...over });
const text = (el: ReactElement): string =>
  renderToStaticMarkup(el)
    .replaceAll("&#x27;", "'")
    .replace(/<\/?b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("pool page", () => {
  test("a visitor learns who funds the pool and is offered nothing to deposit or withdraw", () => {
    const live = {
      cfg: { chainId: 4663, explorerUrl: null },
      wallet: { status: "disconnected", account: null },
      geo: { kind: "open" },
      geoChecked: true,
      status: null,
      contracts: null,
      stream: { subscribe: () => () => {} },
      reorgEpoch: 0,
    } as unknown as Live;
    const el = (
      <LiveContext.Provider value={live}>
        <PoolPage route="/pool" />
      </LiveContext.Provider>
    );
    const t = text(el);
    expect(t).toContain(poolCopy.POOL_FUNDING);
    expect(renderToStaticMarkup(el)).not.toMatch(/<form|<input/);
    expect(t).not.toMatch(/Withdraw|Your pool shares/);
  });

  test("the size, what is reserved and the most a day can cost", () => {
    const t = text(<PoolInfo pool={pool()} />);
    expect(t).toContain("Size of the pool 1,000.00 USDG");
    expect(t).toContain("Reserved for open markets 100.00 USDG");
    expect(t).toContain("The most a day can cost the pool 100.00 USDG");
    expect(t).toContain("the 14 markets listed for 2026-11-25, 10% of the pool now");
    const none = text(<PoolInfo pool={pool({ dayLoss: null })} />);
    expect(none).toContain("The most a day can cost the pool No market listed yet");
    expect(none).not.toContain("adds up the budgets");
  });

  test("the return: past results, a negative one marked, never a rate for a year", () => {
    const el = <PoolInfo pool={pool()} />;
    const t = text(el);
    expect(t).toContain("Last 7 days: +0.41%");
    expect(renderToStaticMarkup(el)).toContain('<b class="live-negative">−2.10%</b>');
    expect(t).toContain("not a forecast");
    expect(t).not.toMatch(/per year|annual|yearly/i);
  });

  test("no history: a sentence, never a zero", () => {
    const none = { ...pool().poolReturn, days7: null, days30: null };
    const t = text(<PoolInfo pool={pool({ poolReturn: none })} />);
    expect(t).toContain("Last 7 days: No history yet");
    expect(t).not.toContain(" 0.00%");
  });

  test("the review status and the delay in force; a failed read gives no number", () => {
    const at = (minDelaySeconds: number | null) =>
      text(<PoolInfo pool={pool({ timelock: { minDelaySeconds } })} />);
    expect(at(3_600)).toContain(poolCopy.CONTRACT_REVIEW);
    expect(at(3_600)).toContain("waits at least 1 hour before it takes effect.");
    expect(at(172_800)).toContain("waits at least 48 hours before it takes effect.");
    expect(at(null)).toContain("could not be read from the chain");
    expect(at(null)).not.toContain("1 hour");
  });

  test("the one address that can fund it, or that it could not be read", () => {
    const at = (depositor: `0x${string}` | null) =>
      text(<PoolInfo pool={pool({ funding: { ...pool().funding, depositor } })} />);
    const address = "0x37D78FD1c9F2e50fD4BA1864A536486D6f0ebdCa";
    expect(at(address)).toContain(`can put money into the pool: ${address}`);
    expect(at(null)).toContain("could not be read from the chain");
    expect(at(null)).not.toContain("0x");
  });

  test("nothing on it invites a deposit", () => {
    const el = <PoolInfo pool={pool()} />;
    expect(text(el)).not.toMatch(/deposit|you receive|opening/i);
    expect(renderToStaticMarkup(el)).not.toMatch(/<button|<form|<input/);
  });
});
