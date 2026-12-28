// The texts of the day of the deploy: made from a record, the same on a second run, and never out of step with the record that
// is in the repository.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chain } from "@closari/core";
import { type Address, getAddress } from "viem";
import example from "../../infra/launch/manifest.example.json";
import { readDeployment } from "./deploy.ts";
import {
  addressTable,
  agents,
  changelog,
  coreStaking,
  coreViews,
  coreViewsProblem,
  FIRST_DAY,
  readme,
  sourceOf,
} from "./deployed-docs.ts";
import { DEPLOYED_PATH } from "./files.ts";
import { predict } from "./predict.ts";
import { synthetic } from "./testing.ts";

type Stock = chain.LaunchStock;
const ROOT = join(import.meta.dir, "../..");
const file = (f: string) => readFileSync(join(ROOT, f), "utf8");
const { addresses } = predict(synthetic(0x11) as Address, synthetic(0x12) as Address);
const addressesIn = (text: string) =>
  [
    ...text.matchAll(
      /^\| `\w+` \| \[`(0x[0-9a-fA-F]{40})`\]\(https:\/\/[^)]*\/address\/(0x[0-9a-fA-F]{40})\)/gm,
    ),
  ].map(([, shown, linked]) => [shown, linked]);

describe("the texts of the deploy", () => {
  const next = readme(file("README.md"), addresses, "2026-12-25");

  test("every contract of the record is in the table, once, checksummed, with its link", () => {
    const want = Object.values(addresses).map((a) => getAddress(a));
    const got = addressesIn(addressTable(addresses, false));
    expect(got.map(([shown]) => shown as string).sort()).toEqual([...want].sort());
    for (const [shown, linked] of got) expect(linked).toBe(shown as string);
  });

  test("the staking address is called reserved until the record has the contract", () => {
    expect(addressTable(addresses, false)).toContain(
      "no contract is there until $CLSR staking opens",
    );
    const open = addressTable(addresses, true);
    expect(open).not.toContain("Reserved");
    expect(open).toContain("Stakes of $CLSR");
  });

  test("the README says when, names the review, and nothing says any more that it is not deployed", () => {
    expect(next).toContain(
      `**Deployed on Base on 2026-12-25, first trading day ${FIRST_DAY}.** The contracts have not had an external`,
    );
    expect(next).toContain('badge/deployed-2026--12--25-2e8b57" alt="Deployed on 2026-12-25"');
    expect(next).toMatch(/^\| \*\*M8\*\* \|[^\n]*\| ✅ deployed on 2026-12-25 \|$/m);
    expect(next).not.toMatch(
      /not deployed|preparing(%20| )the|No Closari contract|public test\s*>? *network/i,
    );
    expect(next).toContain('alt="Base 8453">');
  });

  test("a second run changes nothing, and another record or day takes the place of the one before", () => {
    expect(readme(next, addresses, "2026-12-25")).toBe(next);
    const spare = predict(synthetic(0x13) as Address, synthetic(0x12) as Address).addresses;
    const moved = readme(next, spare, "2026-12-26");
    expect(addressesIn(moved)).toHaveLength(Object.keys(spare).length);
    expect(moved).toContain(getAddress(spare.factory));
    expect(moved).not.toContain(getAddress(addresses.factory));
    expect(moved).not.toMatch(/deployed on (Base on )?2026-12-25|2026--12--25/i);
  });

  test("the changelog and the rules for agents", () => {
    const log = changelog(file("CHANGELOG.md"), "2026-12-25");
    expect(log).toContain(`## 1.0.0 (deployed on 2026-12-25, first trading day ${FIRST_DAY})`);
    expect(changelog(log, "2026-12-25")).toBe(log);
    expect(agents(file("AGENTS.md"))).not.toContain("undeployed");
  });

  const VIEWS: Record<string, Address> = Object.fromEntries(
    chain.LAUNCH_STOCKS.map(({ ticker }, i) => [ticker, getAddress(synthetic(0xe1 + i))]),
  );
  const [FIRST, SECOND, LAST] = [0, 1, -1].map((i) => chain.LAUNCH_STOCKS.at(i)) as [
    Stock,
    Stock,
    Stock,
  ];
  test("the table says which of Coinbase's tokens each view answers for", () => {
    const rows = addressTable(addresses, false, VIEWS).split("\n");
    const row = rows.find((r) => r.startsWith(`| \`StockView\` of ${FIRST.ticker}`));
    expect(row).toContain(VIEWS[FIRST.ticker] as string);
    expect(row).toContain(FIRST.token);
  });

  test("core's list gets the views, each at its own stock, and a second run changes nothing", async () => {
    const before = file("packages/core/src/chain.ts");
    const after = coreViews(before, VIEWS);
    expect(coreViews(after, VIEWS)).toBe(after);
    const path = join(mkdtempSync(join(tmpdir(), "closari-core-")), "chain.ts");
    writeFileSync(path, after);
    const { LAUNCH_STOCKS } = (await import(path)) as typeof chain;
    expect(Object.fromEntries(LAUNCH_STOCKS.map(({ ticker, view }) => [ticker, view]))).toEqual(
      VIEWS,
    );
    // Nothing else is touched.
    const without = (s: string) => s.replace(/view: (null|"0x\w{40}"),/g, "");
    expect(without(after)).toBe(without(before));
    expect(coreViewsProblem(VIEWS, LAUNCH_STOCKS)).toBeNull();
    const own = VIEWS[FIRST.ticker] as Address;
    expect(coreViewsProblem({ ...VIEWS, [SECOND.ticker]: own }, LAUNCH_STOCKS)).toContain(
      `of ${SECOND.ticker}:`,
    );
    // A stock that is not deployed yet has no view, and the check says that the site must not show it.
    const { [LAST.ticker]: _, ...fewer } = VIEWS;
    const shown = LAUNCH_STOCKS.slice(0, -1);
    expect(coreViews(after, fewer)).toMatch(
      new RegExp(`ticker: "${LAST.ticker}",[^}]*view: null,`),
    );
    expect(coreViewsProblem(fewer, [...shown, { ...LAST, view: null }])).toContain(
      `the site shows ${LAST.ticker}, which this deploy does not list`,
    );
    expect(coreViewsProblem(fewer, shown)).toBeNull();
    expect(() => coreViews(before, { ...VIEWS, NONE: own })).toThrow("has no NONE");
    expect(() => coreViews("export {};", VIEWS)).toThrow("is not found");
  });

  test("core's list in this repository has the views of the record, once there is one", () => {
    if (existsSync(DEPLOYED_PATH)) expect(coreViewsProblem(sourceOf(false).views)).toBeNull();
  });

  test("the staking contract's code hash goes into core's constant, and out again", () => {
    const before = file("packages/core/src/chain.ts");
    const hash = `0x${"ab".repeat(32)}` as const;
    const after = coreStaking(before, addresses.staking, hash);
    expect(after).toContain(`codeHash: "${hash}" as`);
    expect(after).toContain(`address: "${getAddress(addresses.staking)}"`);
    expect(coreStaking(after, sourceOf(false).addresses.staking, chain.STAKING.codeHash)).toBe(
      before,
    );
    expect(() => coreStaking("export {};", addresses.staking, null)).toThrow("is not found");
  });

  test("a README without the places is refused", () => {
    expect(() => readme("# Another text\n", addresses, "2026-12-25")).toThrow("is not found");
  });
});

test("the README in this repository names the contracts of the record; before the deploy, those of the first prediction", () => {
  const text = file("README.md");
  const got = addressesIn(text).map(([shown]) => shown as string);
  if (got.length === 0) {
    expect(text).toContain("**No Closari contract is on Base yet.**");
    return;
  }
  const source = sourceOf(!existsSync(DEPLOYED_PATH));
  expect(got.sort()).toEqual(
    Object.values(source.addresses)
      .map((a) => getAddress(a))
      .sort(),
  );
  expect(text).not.toContain("No Closari contract is on Base yet");
});

test("the changelog has the launch's own figures and the commit of the deploy", () => {
  const log = file("CHANGELOG.md");
  const { assets } = example;
  const budgets = Object.values(assets).map(({ budgetAbove }) => Number(budgetAbove) / 1e6);
  const day = budgets.reduce((sum, b) => sum + b, 0);
  expect(log).toContain(`its budget of ${budgets[0]} USDC, so ${day} USDC a day`);
  expect(log).toContain(`\`${readDeployment(DEPLOYED_PATH).commit}\``);
  expect(log).not.toContain("USDG");
});
