// The pool page as a visitor reads it (M9), one test per state, rendered to text.
import { describe, expect, test } from "bun:test";
import { poolCopy } from "@closari/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import PoolPage from "../../src/app/Pool.tsx";
import Deposit from "../../src/app/PoolDeposit.tsx";
import { PoolInfo } from "../../src/app/PoolPanels.tsx";
import type { Pool } from "../../src/live/api/types.ts";
import type { PoolState } from "../../src/live/pool-state.ts";
import fixture from "../fixtures/api/pool.json" with { type: "json" };

const pool = (over: Partial<Pool> = {}): Pool => ({ ...(fixture.data as Pool), ...over });
const text = (el: ReactElement): string =>
  renderToStaticMarkup(el)
    .replaceAll("&#x27;", "'")
    .replace(/<\/?b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("pool page", () => {
  const live = (over: Partial<Live> = {}) =>
    ({
      cfg: { chainId: 4663, explorerUrl: null },
      wallet: { status: "disconnected", account: null },
      geo: { kind: "open" },
      geoChecked: true,
      status: null,
      contracts: null,
      stream: { subscribe: () => () => {} },
      reorgEpoch: 0,
      ...over,
    }) as unknown as Live;

  test("a visitor without a wallet reads who can fund the pool and every point of the disclosure", () => {
    const el = (
      <LiveContext.Provider value={live()}>
        <PoolPage route="/pool" />
      </LiveContext.Provider>
    );
    const t = text(el);
    expect(t).toContain(poolCopy.POOL_FUNDING);
    // Nothing has been read yet: the text says so instead of a figure.
    const none = {
      dayBudget: null,
      maxReservedBps: null,
      delaySeconds: null,
      exitFeeCapBps: null,
      reservedCapBps: null,
      minRequest: null,
    };
    for (const p of poolCopy.poolDisclosure(none).points) expect(t).toContain(p);
    expect(t).not.toMatch(/Withdraw now|Your pool shares/);
  });

  describe("the deposit form", () => {
    const U = 1_000_000n;
    const TEAM = "0x37D78FD1c9F2e50fD4BA1864A536486D6f0ebdCa";
    const state = (over: Partial<PoolState> = {}): PoolState => ({
      block: 10n,
      blockTs: 1_795_639_000,
      cap: 10_000n * U,
      depositor: TEAM,
      navDeposit: 100n * U,
      navInstant: 100n * U,
      supply: 100n * U,
      freeCash: 100n * U,
      queueEstimate: 0n,
      exitFeeBps: 25,
      maxReservedBps: 2_000,
      exitFeeCapBps: 100,
      reservedCapBps: 5_000,
      minRequest: 10n * U,
      freezeFrom: null,
      tradedLive: 0n,
      shares: 0n,
      owed: 0n,
      usdg: 0n,
      ...over,
    });
    const form = (s: PoolState | null, over: Partial<Live> = {}, failed = false) => (
      <LiveContext.Provider value={live(over)}>
        <Deposit state={s} failed={failed} pool={pool()} reload={() => {}} />
      </LiveContext.Provider>
    );
    const POINTS = poolCopy.poolDisclosure({
      dayBudget: pool().deposits.dayBudget,
      maxReservedBps: 2_000,
      delaySeconds: 3_600,
      exitFeeCapBps: 100,
      reservedCapBps: 5_000,
      minRequest: 10n * U,
    });

    test("every point, the tick unticked, the room, the cap and the minimums, before any button", () => {
      const t = text(form(state()));
      for (const p of POINTS.points) expect(t).toContain(p);
      expect(t).toContain("With 1 hour of notice the team can raise the budgets");
      expect(t).toContain(POINTS.accept);
      const html = renderToStaticMarkup(form(state()));
      expect(html).toContain('type="checkbox"');
      expect(html).not.toMatch(/checked/);
      expect(t).toContain("Room for deposits now: 9,900.00 USDG. The cap is 10,000.00 USDG");
      expect(t).toContain("A deposit is at least 12 USDG.");
      expect(t).toContain(
        "Deposits work best between the evening's settlement and the first trade of the next day. During trading they are often refused.",
      );
      expect(t).toContain("must be worth at least 10 USDG at the current value");
    });

    test("closed, full, frozen and unread: the sentence instead of the button, the points still there", () => {
      for (const [s, sentence] of [
        [state({ cap: 0n }), "Deposits are closed. Withdrawals stay open."],
        [state({ navDeposit: 10_000n * U }), "The pool has reached its cap"],
        [state({ freezeFrom: 1, tradedLive: 1n }), "Deposits are paused until"],
        [state({ cap: null }), "The pool's cap could not be read"],
        [null, "The pool could not be read from the network"],
      ] as const) {
        const el = form(s, {}, s === null);
        expect(text(el)).toContain(sentence);
        expect(renderToStaticMarkup(el)).not.toMatch(/<form|<input/);
        // The reason is the first thing on the panel.
        expect(text(el).trim()).toStartWith(`Deposit ${sentence}`);
        expect(text(el)).toContain(poolCopy.SIMULATION);
      }
    });

    test("a blocked region goes before the pool's own state, and names the withdrawals", () => {
      const t = text(form(state(), { geo: { kind: "blocked", country: "FR" } }));
      expect(t).toContain("Deposits are not available from your region. Withdrawals stay open.");
    });

    test("no rate beside it, promised or for a year", () => {
      expect(text(form(state()))).not.toMatch(/per year|annual|yearly|expected|forecast/i);
    });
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
    expect(t).toContain("Since the launch: −1.35%");
    expect(t).toContain(
      "One pool share was worth 1.000000 USDG at the launch and is worth 1.020408 USDG now",
    );
    expect(t).toContain("Last 7 days: +0.41%");
    expect(renderToStaticMarkup(el)).toContain('<b class="live-negative">−2.10%</b>');
    expect(t).toContain("not a forecast");
    expect(t).not.toMatch(/per year|annual|yearly/i);
  });

  test("no history: a sentence, never a zero", () => {
    const none = { ...pool().poolReturn, sinceLaunch: null, days7: null, days30: null };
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

  test("the team's own address, or that it could not be read", () => {
    const at = (depositor: `0x${string}` | null) =>
      text(<PoolInfo pool={pool({ funding: { ...pool().funding, depositor } })} />);
    const address = "0x37D78FD1c9F2e50fD4BA1864A536486D6f0ebdCa";
    expect(at(address)).toContain(`which the cap does not bind: ${address}`);
    expect(at(null)).toContain("could not be read from the chain");
    expect(at(null)).not.toContain("0x");
  });

  test("the cap and the room, closed and unread", () => {
    const at = (cap: string | null, room: string | null) =>
      text(<PoolInfo pool={pool({ deposits: { ...pool().deposits, cap, room } })} />);
    expect(at("10000000000", "8995000000")).toContain("Cap for the whole pool 10,000.00 USDG");
    expect(at("10000000000", "8995000000")).toContain("Room for deposits 8,995.00 USDG");
    expect(at("0", "0")).toContain("Cap for the whole pool Deposits are closed");
    expect(at(null, null)).toContain("Cap for the whole pool Not read");
  });
});
