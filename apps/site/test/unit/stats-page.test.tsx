// The stats page's growth targets: the API's note while it sends none, a table as soon as it sends some.
import { describe, expect, test } from "bun:test";
import { THRESHOLDS_NOTE } from "@closari/core";
import { renderToStaticMarkup } from "react-dom/server";
import { Thresholds } from "../../src/app/Stats.tsx";
import type { Stats } from "../../src/live/api/types.ts";
import stats from "../fixtures/api/stats.json" with { type: "json" };

const data = stats.data as Stats;
const html = (over: Partial<Stats>) =>
  renderToStaticMarkup(<Thresholds s={{ ...data, ...over }} />);

describe("growth targets", () => {
  test("none for the small launch: the API's own sentence", () => {
    expect([data.thresholds, data.thresholdsNote]).toEqual([[], THRESHOLDS_NOTE]);
    expect(html({})).toContain(THRESHOLDS_NOTE);
    expect(html({})).not.toContain("<table");
    // An empty list without a note is not dressed up.
    expect(html({ thresholdsNote: null })).toContain("No growth targets reported.");
  });
  test("a list with targets is shown as before", () => {
    const some = html({
      thresholds: [
        {
          metric: "uniqueWallets",
          offsetDays: 14,
          threshold: 250,
          date: "2027-01-11",
          status: "PENDING",
          valueAtDate: null,
        },
      ],
      thresholdsNote: null,
    });
    for (const x of ["Unique trading wallets", "<td>250</td>", "Pending until 2027-01-11"])
      expect(some).toContain(x);
    expect(some).not.toContain(THRESHOLDS_NOTE);
  });
});
