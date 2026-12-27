// The claims come from the API; what a click needs comes from the chain, and can be later or missing. Then the buttons wait
// and the page says why: a click that sends nothing would look like a claim that failed.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import { Claims } from "../../src/app/Portfolio.tsx";
import type { Account } from "../../src/live/api/types.ts";
import { CONTRACTS_ERROR, CONTRACTS_LOADING } from "../../src/live/desk.ts";

const MARKET = `0x${"11".repeat(20)}` as const;
const account = {
  claimable: [{ market: MARKET, amount: "2500000" }],
  positions: [],
} as unknown as Account;
const render = (over: Record<string, unknown>) =>
  renderToStaticMarkup(
    <LiveContext.Provider
      value={
        {
          wallet: { status: "connected", account: MARKET, error: null },
          onRightChain: true,
          geo: { kind: "open" },
          contracts: null,
          contractsError: false,
          ...over,
        } as unknown as Live
      }
    >
      <Claims account={account} deferred={[]} reload={() => {}} />
    </LiveContext.Provider>,
  );
const buttons = (html: string) =>
  [...html.matchAll(/<button[^>]*>/g)].map(([b]) => / disabled=""/.test(b));

describe("the claims of the portfolio", () => {
  test("wait for the contracts, and say so", () => {
    const html = render({});
    expect(buttons(html)).toEqual([true, true]); // the market's own, and "Claim all"
    expect(html).toContain(CONTRACTS_LOADING);
    expect(render({ contractsError: true })).toContain(CONTRACTS_ERROR);
  });
  test("can be clicked as soon as the contracts are known", () => {
    const html = render({ contracts: {} });
    expect(buttons(html)).toEqual([false, false]);
    expect(html).not.toContain(CONTRACTS_LOADING);
  });
});
