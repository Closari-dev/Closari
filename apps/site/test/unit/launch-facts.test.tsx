// What each build of the site says about stocks, markets, sizes, fees and hours, against the launch manifest.
import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import manifest from "../../../../infra/launch/manifest.example.json" with { type: "json" };
import { Picker } from "../../src/app/Settlements.tsx";
import type { StatusSettlement } from "../../src/live/api/types.ts";
import { baseFeeBps, dayBudget, joined, launch, universe } from "../../src/markets.js";

type Pages = Record<string, string>;
const env = (chainId: string) => ({
  VITE_CLOSARI_API_URL: "https://site.invalid/api",
  VITE_CLOSARI_CHAIN_ID: chainId,
  VITE_CLOSARI_RPC_URL: "https://rpc.invalid",
  VITE_CLOSARI_FACTORY: `0x${"11".repeat(20)}`,
});
async function render(extra: Record<string, string>): Promise<Pages> {
  const clean = Object.entries(process.env).filter(([k]) => !k.startsWith("VITE_"));
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../render-pages.tsx")], {
    env: { ...Object.fromEntries(clean), ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  if ((await p.exited) !== 0) throw new Error(err);
  return JSON.parse(out) as Pages;
}
let paper: Pages;
let testnet: Pages;
let mainnet: Pages;
beforeAll(async () => {
  [paper, testnet, mainnet] = await Promise.all([
    render({}),
    render(env("31337")),
    render(env("8453")),
  ]);
}, 60_000);

/** The text of a page, block by block, with the texts that only a screen reader or a tooltip gives. */
const blocks = (html: string): string[] =>
  html
    .replace(
      /<(?:img|svg|a|button|input)[^>]*?(?:alt|aria-label|title|placeholder)="([^"]*)"/g,
      "\n$1\n<x",
    )
    .replace(
      /<\/?(?:p|h\d|li|dt|dd|div|section|a|button|small|summary|td|th|label|nav)[^>]*>/g,
      "\n",
    )
    .replace(/<[^>]*>/g, "")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&")
    .split("\n")
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);
const text = (html: string | undefined) => blocks(html ?? "").join(" ");

test("the launch's values on the site are the launch manifest's", () => {
  const { assets, fees, pool, launchDate } = manifest;
  expect(launch.tickers).toEqual(Object.keys(assets));
  for (const a of Object.values(assets)) expect(Number(a.budgetAbove) / 1e6).toBe(launch.budget);
  expect(manifest.template).toEqual({ strikeBps: [0], edgeBps: [] });
  for (const [ticker, a] of Object.entries(assets))
    expect([ticker, a.tickPrice8 / 1e8]).toEqual([
      ticker,
      launch.fine.includes(ticker) ? launch.fineTick : launch.tick,
    ]);
  expect(Number(pool.openingAmount) / 1e6).toBe(launch.pool);
  expect(pool.limits.maxReservedBps / 100).toBe(launch.allPct);
  expect(pool.limits.maxBudgetBps / 100).toBe(launch.onePct);
  expect(fees.launchPeriod.baseFeeBps).toBe(baseFeeBps);
  expect(fees.baseFeeBps).toBe(launch.fullFeeBps);
  const days = (Date.parse(fees.launchPeriod.endDate) - Date.parse(launchDate)) / 86_400_000;
  expect(launch.fullFeeWeeks * 7).toBe(days);
});

describe("the live site", () => {
  const live = () => [["mainnet", mainnet] as const, ["testnet", testnet] as const];

  test("counts and shows the launch's stocks, not the paper desk's twelve", () => {
    for (const [, pages] of live()) {
      const m = text(pages["/markets"]);
      expect(m).toContain(`Markets(0${launch.tickers.length})`);
      expect(m).toContain(
        `One market a stock on each trading day, for ${joined(launch.tickers)}: does the token close above its price at the listing?`,
      );
      expect(m).not.toMatch(/\b84\b|\b12\b|twelve|daily markets on|\$\d/);
      const cards = [...(pages["/markets"] ?? "").matchAll(/class="market-card" href="([^"]*)"/g)];
      expect(cards.map(([, href]) => href)).toEqual(
        launch.tickers.map((t) => `/terminal/${t.toLowerCase()}`),
      );
      expect(pages["/markets"]).not.toContain('aria-label="Market format"');
      expect(pages.header).toContain(`<sup>${launch.tickers.length}</sup>`);
      expect(pages.header).not.toContain("Paper session");
    }
  });

  test("names no other stock and no range market, unless it speaks of the paper desk or says that there is none", () => {
    const others = universe
      .map((a) => a.ticker as string)
      .filter((t) => !launch.tickers.includes(t));
    const other = new RegExp(
      `\\b(${others.join("|")})\\b|\\branges?\\b(?! of)|\\bladder\\b|\\bbuckets?\\b|\\bintervals?\\b|\\bsix strikes\\b|\\bseven markets\\b|\\btwelve\\b|\\b84\\b`,
      "i",
    );
    // The settlement rules name strikes, edges and ranges because the contracts can list them.
    const isRule = (t: string) =>
      /strike or (an? )?(range |interval |bucket )?edge|strike or a bucket edge|0\.5% of an edge/i.test(
        t,
      );
    const TRUE_AS_IT_IS = [
      "A row of compartments represents possible closing ranges.", // what a picture shows
      "Illustrated Closari exchange hall with a TSLA closing-range example.", // the same
      "Stop the primary keeper during a simulated twelve-token session.", // a test of the software
      "Amounts are in base units", // how the contracts number the outcomes, of a range market too
    ];
    const found: string[] = [];
    for (const [site, pages] of live())
      for (const [route, html] of Object.entries(pages)) {
        // The article about ranges says in its deck and in its opening paragraph that they are the paper desk's.
        if (route === "/journal/range") {
          expect(text(html)).toContain(
            "The launch has no range markets; the paper desk shows them",
          );
          continue;
        }
        for (const t of blocks(html))
          if (
            other.test(t) &&
            !/paper|has no range|no range markets/i.test(t) &&
            !isRule(t) &&
            !TRUE_AS_IT_IS.some((x) => t.startsWith(x))
          )
            found.push(`${site} ${route}: ${t.slice(0, 160)}`);
      }
    expect(found).toEqual([]);
  });

  test("calls itself neither a preview nor a sample session, at the foot of every page and in the menu", () => {
    for (const [pages, stage, network] of [
      [paper, "Design preview", "Sample session"],
      [testnet, "Stock-close markets", "Test network"],
      [mainnet, "Stock-close markets", "Base"],
    ] as const) {
      expect(pages.footer).toContain(`<span>Closari · ${stage}</span>`);
      expect(pages.footer).toContain(`<span>${network} / USDC</span>`);
    }
    // The terms have a section on the paper terminal, with that heading.
    for (const [, pages] of live())
      for (const [route, html] of Object.entries(pages))
        expect([route, text(html).replace("Paper session All balances", "")]).toEqual([
          route,
          expect.not.stringMatching(/design preview|paper session|sample session \//i),
        ]);
  });

  test("says what kind of money it is", () => {
    expect(mainnet.faq).toContain("Yes. The terminal trades real USDC on Base");
    expect(testnet.faq).toContain("No. This is a test network");
    for (const [, pages] of live()) expect(pages.faq).not.toContain("This is a paper terminal");
    for (const pages of [paper, testnet, mainnet])
      expect(text(pages["/docs/terms"])).toContain(
        "positions in the paper terminal are illustrative",
      );
  });
});

test("the paper site keeps its twelve stocks and says that it is another template", () => {
  const m = text(paper["/markets"]);
  expect(m).toContain("Markets(12)");
  expect(m).toContain("84 daily markets on 12 stock tokens. The paper desk uses another template");
  expect(paper.header).toContain("<sup>12</sup>");
  expect(paper.faq).toContain("This is a paper terminal.");
});

test("fees, limits and hours are the same on every build", () => {
  for (const pages of [paper, testnet, mainnet]) {
    const fees = text(pages["/docs/fees"]);
    expect(fees).toContain(
      "The base fee is 0.25% of trade value on buys and sells during the launch period.",
    );
    // The owner has to set it: the site says a plan, not a promise.
    expect(fees).toContain("The plan is 0.50% from two weeks after the first trading day on");
    expect(fees).not.toMatch(/20\d\d-\d\d-\d\d/);
    expect(fees).not.toContain("proposed");
    const pool = text(pages["/field/liquidity"]);
    expect(pool).toContain(
      `20 of the 100 USDC with which the team starts the pool. The markets of a launch day take ${dayBudget}.`,
    );
    expect(pool).toContain(`each market gets ${launch.budget} USDC, for small trades only.`);
    expect(pool).not.toMatch(/50 %|5,000|10,000 USDC pool/);
    expect(text(pages["/protocol"])).toContain("until the US market opens at 9:30 ET");
  }
});

test("the settlement form offers the launch's stocks, and any other that the API has a day of", () => {
  const options = (rows: Partial<StatusSettlement>[]) =>
    [
      ...renderToStaticMarkup(<Picker rows={rows as StatusSettlement[]} />).matchAll(
        /<option value="([^"]*)"/g,
      ),
    ].map(([, t]) => t);
  expect(options([])).toEqual(launch.tickers);
  expect(options([{ ticker: "TSLA" }, { ticker: "SPY" }, { ticker: null }])).toEqual([
    ...launch.tickers,
    "SPY",
  ]);
});
