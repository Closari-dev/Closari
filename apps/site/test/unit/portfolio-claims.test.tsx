// The claims come from the API; what a click needs comes from the chain, and can be later or missing. Then the buttons wait
// and the page says why: a click that sends nothing would look like a claim that failed.
import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import NetworkGuard from "../../src/app/NetworkGuard.tsx";
import { Builder, Claims } from "../../src/app/Portfolio.tsx";
import type { Account, BuilderInfo } from "../../src/live/api/types.ts";
import { CONTRACTS_ERROR, CONTRACTS_LOADING } from "../../src/live/desk.ts";

const MARKET = `0x${"11".repeat(20)}` as const;
const account = {
  claimable: [{ market: MARKET, amount: "2500000" }],
  positions: [],
} as unknown as Account;
const claims = <Claims account={account} deferred={[]} reload={() => {}} />;
const render = (over: Record<string, unknown>, el: ReactElement = claims) =>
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
      {el}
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

describe("every button inside the network guard", () => {
  const waits = /<fieldset[^>]* disabled="">.*<button.*<\/fieldset>/;
  const info = {
    accruals: [{ market: MARKET, fees: "10", amount: "5", claimed: false }],
    claimable: [MARKET],
  } as unknown as BuilderInfo;
  const guarded = (
    <NetworkGuard>
      <button type="button">Go</button>
    </NetworkGuard>
  );
  const all: [string, ReactElement][] = [
    ["any", guarded],
    ["builder rebates", <Builder key="b" info={info} positions={[]} reload={() => {}} />],
  ];
  for (const [name, el] of all)
    test(`waits for the contracts, and says so: ${name}`, () => {
      expect(render({}, el)).toMatch(waits);
      expect(render({}, el)).toContain(CONTRACTS_LOADING);
      expect(render({ contractsError: true }, el)).toContain(CONTRACTS_ERROR);
      expect(render({ contracts: {} }, el)).not.toContain("<fieldset");
    });
});
