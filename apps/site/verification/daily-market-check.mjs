import assert from "node:assert/strict";
import {
  accountState,
  contract,
  quote,
  marketPath,
  universe,
  strikeLevels,
  chances,
} from "../src/markets.js";
const ids = new Set(),
  links = new Set();
for (const asset of universe) {
  let lastStrike = -Infinity,
    lastYes = Infinity;
  for (const offset of strikeLevels) {
    const m = contract(asset, "Strike", offset);
    assert.ok(m.strike > lastStrike && m.probabilities[0] < lastYes);
    assert.equal(
      Math.round(m.strike * 100),
      Math.floor(
        (Math.round(m.reference * 100) * (10000 + offset) + 5000) / 10000,
      ),
    );
    assert.equal(m.equivalent, m.strike / asset.multiplier);
    lastStrike = m.strike;
    lastYes = m.probabilities[0];
    ids.add(m.id);
    links.add(marketPath(m));
    const q = quote(m, [], 0, 50, "Buy");
    assert.equal(q.priceAfter, chances(m, [50, 0])[0]);
    assert.ok(q.priceAfter > m.probabilities[0]);
    assert.ok(q.fee >= q.value * 0.0025 && q.fee - q.value * 0.0025 < 0.000001);
  }
  for (const kind of ["Range"]) {
    const m = contract(asset, kind, "daily");
    ids.add(m.id);
    links.add(marketPath(m));
    assert.equal(m.labels.length, 3);
  }
}
assert.equal(ids.size, 84);
assert.equal(links.size, 84);
const [nvda, tsla] = universe;
assert.equal(contract(nvda, "Strike", 150).strike, 190);
assert.deepEqual(contract(tsla, "Range", "daily").boundaries, [394, 406]);
const fill = {
  ticker: "NVDA",
  format: "Strike",
  quantity: 100,
  outcome: 0,
  side: "Buy",
};
const state = accountState([
  fill,
  { ...fill, listing: -150 },
  { ...fill, listing: 150, side: "Sell", quantity: 40 },
]);
assert.equal(state.positions["NVDA|Strike|0"].shares, 60);
assert.equal(
  state.positions[contract(nvda, "Strike", -150).id + "|0"].shares,
  100,
);
const old = accountState([{ ...fill, ticker: "TSLA" }]);
const oldMarket = Object.values(old.positions)[0].market;
assert.equal(oldMarket.strike, 400);
assert.ok(marketPath(oldMarket).includes("series=example"));
assert.notEqual(oldMarket.id, contract(tsla, "Strike", 150).id);
assert.equal(accountState([{ ...fill, listing: 333 }]).trades.length, 0);
assert.equal(
  quote(contract(nvda, "Strike", -500), [], 0, 25000, "Buy").outsideLimits,
  true,
);
console.log(
  "84 daily market identities and links, strike rounding, fee precision, quote impact, scope of inventory and earlier paper positions verified.",
);
