// What stands right above the button that confirms a trade (M9 H8), rendered to text.
import { describe, expect, test } from "bun:test";
import { poolCopy } from "@closari/core";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import ReviewDialog from "../../src/app/ReviewDialog.tsx";
import type { ApiMarket, Quote } from "../../src/live/api/types.ts";
import { toMarketView } from "../../src/live/markets.ts";
import { OTHER_VOIDS, TIE_PAST, TIE_RULE } from "../../src/voids.js";
import markets from "../fixtures/api/markets.json" with { type: "json" };
import buyQuote from "../fixtures/api/quote-buy.json" with { type: "json" };

const day = markets.data as unknown as ApiMarket[];
const live = {
  cfg: { chainId: 8453, explorerUrl: null },
  status: null,
  geo: { kind: "open" },
} as unknown as Live;
const none = () => {};
const render = (side: "buy" | "sell", markets = day) =>
  renderToStaticMarkup(
    <LiveContext.Provider value={live}>
      <ReviewDialog
        item={{
          view: toMarketView(day[0] as ApiMarket, markets),
          r: {
            side,
            outcome: 1,
            shares: 10_000_000n,
            quote: buyQuote.data as Quote,
            slippageBps: 50,
          },
        }}
        blockTs={null}
        onClose={none}
        onFilled={none}
        onRefresh={none}
        onStale={none}
      />
    </LiveContext.Provider>,
  );

describe("order review", () => {
  test("a buy and a sell say what a void pays: a dividend or a split pays the opening price", () => {
    for (const side of ["buy", "sell"] as const) {
      expect(render(side)).toContain(TIE_RULE);
      expect(render(side)).toContain(OTHER_VOIDS);
      // How often it happened is known for the strike at the listing's price only; this day has seven markets.
      expect(render(side)).not.toContain(TIE_PAST);
      expect(render(side, [day[0] as ApiMarket])).toContain(`${TIE_RULE} ${TIE_PAST}`);
    }
  });
  test("a buy says what a tie pays in USDC, before anybody confirms", () => {
    // 10 shares at 42.2 cents on average; the fixture's market opened at 50 cents.
    expect(render("buy")).toContain(
      "If it is a tie, you get about 0.50 USDC a share, 5.00 USDC for this order, and the fee back.",
    );
    expect(render("sell")).not.toContain("If it is a tie, you get");
  });
  for (const side of ["buy", "sell"] as const)
    test(`the contracts' review status stands directly above "Confirm ${side}"`, () => {
      const html = render(side);
      const status = `${poolCopy.CONTRACT_REVIEW}</p><button type="button" class="ticket-cta">`;
      expect(html).toContain(status);
      expect(html.split(status)[1]).toStartWith(`Confirm ${side}`);
    });
});
