// The public pages, rendered as a visitor's browser gets them: what they say about settlement and where their links lead.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { poolCopy } from "@closari/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Editorial from "../../src/Editorial.jsx";
import { GUARDIAN_VOIDS } from "../../src/links.js";
import {
  contract,
  dailyMarkets,
  launch,
  marketPath,
  strikeLevels,
  universe,
} from "../../src/markets.js";
import { Footer } from "../../src/shared.jsx";
import { articles, chapters, roadmap } from "../../src/stories.js";
import { KEEPER_PAYS, TIE_PAST, TIE_RULE, VOID_PAYS } from "../../src/voids.js";

const real = Object.getOwnPropertyDescriptor(globalThis, "location");
/** The pages read the browser's location; bun has none. */
const visit = (path: string) =>
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: new URL(path, "http://localhost"),
  });
beforeAll(() => {
  visit("/");
});
afterAll(() => {
  if (real) Object.defineProperty(globalThis, "location", real);
  else Reflect.deleteProperty(globalThis, "location");
});

const text = (el: ReactElement): string =>
  renderToStaticMarkup(el)
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&#x27;", "'")
    .replace(/\s+/g, " ");
const page = (route: string) => text(<Editorial route={route} />);

/** Every public page that explains the markets. */
const EVERY = [
  "/markets",
  "/protocol",
  "/docs",
  "/if-closari-stops",
  "/recovery",
  ...chapters.map((c) => c.href),
  ...articles.map((a) => `/journal/${a.slug}`),
  ...["settlement", "fees", "access", "privacy", "terms"].map((d) => `/docs/${d}`),
];

describe("public pages", () => {
  test("trading ends when the US market opens, on every page; the old halt before the bell is gone", () => {
    expect(page("/field/settlement")).toContain(
      "Buying and selling end when the US market opens, on early-close days too.",
    );
    expect(page("/docs/settlement")).toContain("ends at 9:30 ET, when the US market opens");
    expect(page("/docs/fees")).toContain("from 9:00 to 9:30 ET");
    expect(page("/field/faq")).toContain("From shortly after the previous close until 9:30 ET");
    expect(page("/protocol")).toContain("until the US market opens at 9:30 ET");
    for (const route of EVERY)
      expect([route, page(route)]).toEqual([
        route,
        expect.not.stringMatching(/15:50|15:20|12:50|ten.minute|10 minutes before|\bhalt\b/i),
      ]);
  });

  test("the market index counts the daily markets from the listing template", () => {
    expect(dailyMarkets).toBe(universe.length * (strikeLevels.length + 1));
    expect(page("/markets")).toContain("84 daily markets on 12 stock tokens.");
  });

  test("the protocol page says what the launch lists and how small it is", () => {
    expect(page("/protocol")).toContain(
      `Each market asks whether a token closes above its price at listing. The launch is small: one market a stock, ${launch.budget} USDC each, for small trades only.`,
    );
  });

  test("settlement and keeper: a round's id is submitted, within a settle window", () => {
    expect(page("/field/settlement")).toContain("The settle window closes");
    const keeper = roadmap.find(([id]) => id === "M4")?.join(" ");
    expect(keeper).toContain("finds the Chainlink round for the bell and submits its id");
    expect(keeper).toContain("Its standby must finish settlement.");
  });

  test("the close bounty is credited from a fund and collected with claimBounty", () => {
    const t = page("/if-closari-stops");
    expect(t).not.toContain("receives the close bounty");
    expect(t).toContain(
      "The caller is credited a close bounty as far as the bounty fund allows, and collects it with claimBounty .",
    );
  });
});

test("where a page says that others can deposit, it says what they can lose", () => {
  let said = 0;
  for (const route of EVERY) {
    const t = page(route);
    if (!t.includes(poolCopy.POOL_FUNDING)) continue;
    said += 1;
    expect([route, t]).toEqual([route, expect.stringContaining(poolCopy.LOSE_ALL)]);
    expect([route, t]).toEqual([route, expect.stringContaining(poolCopy.SIMULATION)]);
  }
  expect(page("/field/liquidity")).toContain(poolCopy.POOL_FUNDING);
  expect(page("/journal/pool")).toContain(poolCopy.POOL_FUNDING);
  expect(page("/field/faq")).toContain(poolCopy.POOL_FUNDING);
  expect(said).toBeGreaterThanOrEqual(3);
});

test("no public page says that the pool is closed to others, or speaks of providers", () => {
  for (const route of EVERY)
    expect([route, page(route)]).toEqual([
      route,
      expect.not.stringMatching(
        /liquidity provider|users fund|no deposits|funded by the team|team that funds/i,
      ),
    ]);
});

test("a trader can read whose the guardian is, what it can do and that each void is published", () => {
  expect(page("/protocol")).toContain(
    "The guardian of the markets belongs to the Closari team, which has its own money in the pool. It can void a market before its trading ends: every share is then paid at its average price since the listing, and the fees come back.",
  );
  expect(page("/field/faq")).toContain(
    "The guardian belongs to the Closari team, which has its own money in the pool, and Closari publishes every guardian void with its reason.",
  );
  const rules = renderToStaticMarkup(<Editorial route="/docs/settlement" />);
  expect(rules).toContain(`href="${GUARDIAN_VOIDS}"`);
  expect(page("/docs/settlement")).toContain("but the contract does not check the reason.");
  // The link leads to a file of this repository, which says how to check a reason's hash.
  const file = GUARDIAN_VOIDS.split("/blob/main/")[1] ?? "";
  const list = readFileSync(join(import.meta.dir, "../../../..", file), "utf8");
  expect(list).toContain("cast keccak");
});

test("what a void pays stands on the FAQ, the settlement guide and the recovery page, in the same words", () => {
  expect(VOID_PAYS).toMatch(
    /^If the settlement price lands within 0\.5% of a strike or an edge, or if a dividend or a split voids the market, every share is paid at its opening price, and whoever paid more loses the difference\./,
  );
  expect(VOID_PAYS).toContain(
    "Any other void pays the average price over the last hour of trading",
  );
  expect(TIE_RULE).toContain("Every share is paid at its opening price");
  expect(TIE_RULE).not.toMatch(/average|last hour/);
  for (const route of ["/field/faq", "/docs/settlement", "/if-closari-stops"])
    expect([route, page(route)]).toEqual([route, expect.stringContaining(VOID_PAYS)]);
  // The tie zone, and how often it was hit, where the rules and the question are explained and in the README.
  for (const route of ["/field/faq", "/docs/settlement", "/field/how-it-works"])
    expect([route, page(route)]).toEqual([
      route,
      expect.stringContaining(`${TIE_RULE} ${TIE_PAST}`),
    ]);
  const readme = readFileSync(join(import.meta.dir, "../../../../README.md"), "utf8");
  expect(readme.replace(/\s+/g, " ")).toContain(`${TIE_RULE} ${TIE_PAST}`);
  const said = (f: string) => readFileSync(join(import.meta.dir, "../../src", f), "utf8");
  // The paper review and the live one import the sentence; nobody keeps an older one.
  expect(said("Terminal.jsx")).toContain("{VOID_PAYS}");
  expect(said("app/ReviewDialog.tsx")).toContain("TIE_RULE : VOID_PAYS");
  for (const f of [
    "Terminal.jsx",
    "Editorial.jsx",
    "Recovery.jsx",
    "stories.js",
    "app/ReviewDialog.tsx",
  ])
    expect([f, said(f)]).toEqual([
      f,
      expect.not.stringMatching(/time-weighted|60 minutes|sixty minutes/),
    ]);
});

test("who sends a payout, and that a small one is the holder's to claim", () => {
  expect(page("/field/faq")).toContain(KEEPER_PAYS);
  const read = (f: string) => readFileSync(join(import.meta.dir, "../../../..", f), "utf8");
  expect(read("README.md")).toContain(KEEPER_PAYS);
  expect(read("apps/site/src/app/Portfolio.tsx")).toContain("{KEEPER_PAYS}");
  // The keeper's own default.
  expect(read("apps/keeper/src/config.ts")).toContain('big("CLAIM_MIN", 100_000n)');
});

test("the review status is what it is today, and no page promises a review or a replay", () => {
  for (const route of ["/docs/access", "/docs/terms"])
    expect(page(route)).toContain(poolCopy.CONTRACT_REVIEW);
  const launch = roadmap.at(-1)?.join(" ") ?? "";
  expect(launch).toContain(poolCopy.CONTRACT_REVIEW);
  const rest = [...EVERY.map(page), ...roadmap.flat()]
    .join(" ")
    .replaceAll(poolCopy.CONTRACT_REVIEW, "");
  expect(rest).not.toMatch(/external (security )?review|replay 30 days|replay thresholds|audit/i);
});

describe("links to the paper terminal", () => {
  test("a paper build serves it at /terminal", () => {
    expect(renderToStaticMarkup(<Footer />)).toContain(
      '<a href="/terminal/nvda" class="bracket ">',
    );
    const faq = chapters.find((c) => c.slug === "faq");
    expect(faq?.link).toEqual(["Open the paper terminal", "/terminal/nvda"]);
  });

  test("the paper desk's own links stay on the paper desk: at /paper in a live build", () => {
    const [nvda] = universe;
    if (!nvda) throw new Error("the universe is empty");
    const range = contract(nvda, "Range", "daily");
    visit("/terminal/nvda");
    expect(marketPath(range)).toBe("/terminal/nvda?format=Range");
    visit("/paper/nvda");
    expect(marketPath(range)).toBe("/paper/nvda?format=Range");
    visit("/");
  });
});
