// The staking page before the staking contract exists, and while it is not known whether it does.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import Staking from "../../src/app/Staking.tsx";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
const page = (contracts: object | null, wallet: object) => {
  const live = {
    cfg: { chainId: 8453, explorerUrl: null },
    wallet,
    contracts,
    contractsError: false,
    onRightChain: true,
    geo: { kind: "open" },
    geoChecked: true,
    status: null,
    reorgEpoch: 0,
    steps: [],
  } as unknown as Live;
  return renderToStaticMarkup(
    <LiveContext.Provider value={live}>
      <Staking route="/staking" />
    </LiveContext.Provider>,
  );
};
const wallets = [
  { status: "disconnected", account: null },
  { status: "connected", account: A(9) },
];

test("without the contract the page says so and offers nothing to do, with or without a wallet", () => {
  for (const wallet of wallets) {
    const html = page({ staking: A(3), clsr: null }, wallet);
    expect(html).toContain("Staking is not open yet.");
    expect(html).toContain("no fee discount and no access tier applies");
    expect(html).not.toMatch(/<form|<input|<button|Discount tiers|API access/);
  }
});

test("while the contracts are not read, and once staking is there, the page is the usual one", () => {
  for (const contracts of [null, { staking: A(3), clsr: A(7) }])
    for (const wallet of wallets) {
      const html = page(contracts, wallet);
      expect(html).not.toContain("Staking is not open yet.");
      expect(html).toContain("Discount tiers");
    }
});
