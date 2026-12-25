// The texts of the day of the deploy: made from a record, the same on a second run, and never out of step with the record that
// is in the repository.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, getAddress } from "viem";
import { addressTable, agents, changelog, FIRST_DAY, readme, sourceOf } from "./deployed-docs.ts";
import { DEPLOYED_PATH } from "./files.ts";
import { predict } from "./predict.ts";
import { synthetic } from "./testing.ts";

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
      `**Deployed on Robinhood Chain on 2026-12-25, first trading day ${FIRST_DAY}.** The contracts have not had an external`,
    );
    expect(next).toContain('badge/deployed-2026--12--25-2e8b57" alt="Deployed on 2026-12-25"');
    expect(next).toMatch(/^\| \*\*M8\*\* \|[^\n]*\| ✅ deployed on 2026-12-25 \|$/m);
    expect(next).not.toMatch(
      /not deployed|preparing(%20| )the|No Closari contract|public test\s*>? *network/i,
    );
    expect(next).toContain('alt="Robinhood Chain 4663">');
  });

  test("a second run changes nothing, and another record or day takes the place of the one before", () => {
    expect(readme(next, addresses, "2026-12-25")).toBe(next);
    const spare = predict(synthetic(0x13) as Address, synthetic(0x12) as Address).addresses;
    const moved = readme(next, spare, "2026-12-26");
    expect(addressesIn(moved)).toHaveLength(Object.keys(spare).length);
    expect(moved).toContain(getAddress(spare.factory));
    expect(moved).not.toContain(getAddress(addresses.factory));
    expect(moved).not.toContain("2026-12-25");
  });

  test("the changelog and the rules for agents", () => {
    const log = changelog(file("CHANGELOG.md"), "2026-12-25");
    expect(log).toContain(`## 1.0.0 (deployed on 2026-12-25, first trading day ${FIRST_DAY})`);
    expect(changelog(log, "2026-12-25")).toBe(log);
    expect(agents(file("AGENTS.md"))).not.toContain("undeployed");
  });

  test("a README without the places is refused", () => {
    expect(() => readme("# Another text\n", addresses, "2026-12-25")).toThrow("is not found");
  });
});

test("the README in this repository names the contracts of the record; before the deploy, those of the first prediction", () => {
  const text = file("README.md");
  const got = addressesIn(text).map(([shown]) => shown as string);
  if (got.length === 0) {
    expect(text).toContain("**No Closari contract is on Robinhood Chain yet.**");
    return;
  }
  const source = sourceOf(!existsSync(DEPLOYED_PATH));
  expect(got.sort()).toEqual(
    Object.values(source.addresses)
      .map((a) => getAddress(a))
      .sort(),
  );
  expect(text).not.toContain("No Closari contract is on Robinhood Chain yet");
});
