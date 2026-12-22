// The order ticket between the end of trading and the result (M9), rendered to text.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EndedTicket } from "../../src/app/LiveTicket.tsx";
import type { ApiMarket } from "../../src/live/api/types.ts";
import { toMarketView } from "../../src/live/markets.ts";
import markets from "../fixtures/api/markets.json" with { type: "json" };

const day = markets.data as unknown as ApiMarket[];
const nvda = day[0] as ApiMarket;
const view = toMarketView(nvda, day);
const html = (over: Partial<Parameters<typeof EndedTicket>[0]> = {}) =>
  renderToStaticMarkup(
    <EndedTicket
      view={view}
      blockTs={view.haltTs + 60}
      outcome={1}
      held={null}
      next={null}
      stamp="Live"
      zone="Europe/Athens"
      {...over}
    />,
  ).replaceAll("&#x27;", "'");

describe("the ticket once trading has ended", () => {
  test("says so, when the result comes in the reader's time, and offers nothing to fill in", () => {
    const h = html();
    expect(h).toContain("Trading has ended");
    expect(h).toContain("The result comes after the close, about 16:05 ET (23:05 your time).");
    expect(h).toContain("The next day's markets open after the result.");
    expect(h).not.toMatch(/<input|<button/);
    expect(h).not.toContain("You hold");
  });

  test("the shares held, and the way to the next day's markets once they are open", () => {
    const next = { date: "2026-11-27", href: "/terminal/nvda?date=2026-11-27" };
    const h = html({ held: 12_000_000n, next });
    expect(h).toContain("You hold, Yes");
    expect(h).toContain("12 shares");
    expect(h).toContain('href="/terminal/nvda?date=2026-11-27"');
    expect(h).toContain("Markets for 2026-11-27");
    expect(h).not.toContain("open after the result");
  });

  test("a result that is late is due, not promised for an hour that has passed", () => {
    expect(html({ blockTs: view.closeTs + 900 })).toContain("The result is due now.");
  });
});
