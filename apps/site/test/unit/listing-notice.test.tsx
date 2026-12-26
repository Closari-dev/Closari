// The notice that a stock without a result holds up the next day of all: what it says, and on which pages.
import { describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import ListingNotice, { showsListingNotice } from "../../src/app/ListingNotice.tsx";
import type { Status } from "../../src/live/api/types.ts";
import base from "../fixtures/api/status.json" with { type: "json" };

const TOKEN = `0x${"11".repeat(20)}` as const;
const day = (ticker: string | null, date: string) => ({
  token: TOKEN,
  tokenIsView: true,
  stockToken: TOKEN,
  ticker,
  date,
  voidFrom: calendar.etToUtcSeconds(date, 18, 1),
});
const html = (waits: ReturnType<typeof day>[] | null, path = "/markets") => {
  const status = {
    ...base.data,
    ...(waits && { listingWaits: { note: "The API's own sentence.", for: waits } }),
  } as unknown as Status;
  return renderToStaticMarkup(
    <LiveContext.Provider value={{ status } as unknown as Live}>
      <ListingNotice path={path} />
    </LiveContext.Provider>,
  );
};

describe("the notice about the next listing", () => {
  test("names the stock, says what waits for it, and from when anybody can void the day", () => {
    const t = html([day("INTC", "2026-12-30")]);
    expect(t).toContain("INTC has no result yet for 2026-12-30.");
    expect(t).toContain("From 2026-12-30 18:01 ET on, anybody can void that day");
    expect(t).toContain("The next day’s markets, of every stock, open after that.");
  });
  test("one line for each day that waits; a stock without a name is not guessed", () => {
    const t = html([day("INTC", "2026-12-30"), day(null, "2026-12-30")]);
    expect(t).toContain("INTC has no result yet");
    expect(t).toContain("A stock has no result yet for 2026-12-30.");
  });
  test("is not there when nothing waits, nor before the status is read", () => {
    expect([html(null), html([])]).toEqual(["", ""]);
    const none = renderToStaticMarkup(
      <LiveContext.Provider value={{ status: null } as unknown as Live}>
        <ListingNotice path="/markets" />
      </LiveContext.Provider>,
    );
    expect(none).toBe("");
  });
  test("stands on the pages with markets and on the status page only", () => {
    for (const p of ["/markets", "/terminal/nvda", "/terminal", "/status"])
      expect([p, showsListingNotice(p)]).toEqual([p, true]);
    for (const p of ["/", "/pool", "/docs/terms", "/marketsx", "/paper/nvda"])
      expect([p, showsListingNotice(p)]).toEqual([p, false]);
    expect(html([day("INTC", "2026-12-30")], "/pool")).toBe("");
  });
});
