import { expect, test } from "bun:test";
import reviewed from "../../contracts/deployments/reviewed-code-hashes.json";
import { type CodeHashes, committedHashes } from "../launch/hashes.ts";

// The move to Base adds StockViews and StockView and leaves every other contract alone. These are the hashes of the contracts
// as they were reviewed for Robinhood Chain. `launch:hashes --check` compares the build with the committed file; this test
// compares the committed file with the reviewed one.
test("the eleven contracts that were reviewed have the same code on Base", () => {
  const now = committedHashes();
  const names = Object.keys(reviewed.contracts);
  expect(names).toHaveLength(11);
  expect(Object.fromEntries(names.map((name) => [name, now[name]]))).toEqual(
    reviewed.contracts as CodeHashes,
  );
});

test("only the two views and the deploy scripts are new or changed", () => {
  const known = new Set(Object.keys(reviewed.contracts));
  expect(
    Object.keys(committedHashes())
      .filter((name) => !known.has(name))
      .sort(),
  ).toEqual(["DeployMainnet", "DeployStaking", "StockView", "StockViews"]);
});
