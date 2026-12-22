// The public pages, rendered as a visitor's browser gets them: what they say about settlement and where their links lead.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { poolCopy } from "@closari/core";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Editorial from "../../src/Editorial.jsx";
import { GUARDIAN_VOIDS } from "../../src/links.js";
import { contract, dailyMarkets, marketPath, strikeLevels, universe } from "../../src/markets.js";
import { Footer } from "../../src/shared.jsx";
import { articles, chapters, roadmap } from "../../src/stories.js";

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

  test("the protocol page names the two formats that are listed", () => {
    expect(page("/protocol")).toContain("Take a position above a strike or inside a range.");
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

test("the team funds the pool: no public page invites a deposit or speaks of providers", () => {
  expect(page("/field/liquidity")).toContain(poolCopy.POOL_FUNDING);
  expect(page("/journal/pool")).toContain("it takes no deposits from anyone else");
  for (const route of EVERY)
    expect([route, page(route)]).toEqual([
      route,
      expect.not.stringMatching(/liquidity provider|users fund|depositors/i),
    ]);
});

test("a trader can read whose the guardian is, what it can do and that each void is published", () => {
  expect(page("/protocol")).toContain(
    "The guardian of the markets belongs to the same team that funds the pool. It can void a market before its trading ends: every share is then paid at its average price since the listing, and the fees come back.",
  );
  expect(page("/field/faq")).toContain(
    "The guardian belongs to the same team that funds the pool, and Closari publishes every guardian void with its reason.",
  );
  const rules = renderToStaticMarkup(<Editorial route="/docs/settlement" />);
  expect(rules).toContain(`href="${GUARDIAN_VOIDS}"`);
  expect(page("/docs/settlement")).toContain("but the contract does not check the reason.");
  // The link leads to a file of this repository, which says how to check a reason's hash.
  const file = GUARDIAN_VOIDS.split("/blob/main/")[1] ?? "";
  const list = readFileSync(join(import.meta.dir, "../../../..", file), "utf8");
  expect(list).toContain("cast keccak");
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
