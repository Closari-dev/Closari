# Settlement replay

Checks, before launch, that the code settles the way the published rule says (M8 spec §6). A dataset holds the Chainlink
rounds, token states and blocks of a number of trading days; the replays run on it. So far this workspace has the
dataset format, the window functions and the synthetic dataset.

```
bun run replay generate      # write replay/datasets/synthetic
bun run replay verify [id]   # check one dataset, or all of them
```

## A dataset

`replay/datasets/<window end>/`, all public data. Every bigint is a decimal string.

| File                       | Holds                                                                                                                                                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`            | Window, tickers with their tick and tie band, sources, collector version, RPC kind, sha256 of every other file. Synthetic data also lists its cases with their expected results, and the token-days it leaves out on purpose (`missed`) |
| `sessions.json`            | Every session from three before the window to its end. Early closes are in the list with `listed: false`: they get no markets, so no close bounds the listing of the day after one                                                      |
| `blocks.json`              | For each listed day, the listing block and the settling block, with their timestamps                                                                                                                                                    |
| `chainlink/<ticker>.jsonl` | Every round from the opening of the earliest session, by round id, and the opening round of every phase                                                                                                                                 |
| `tokens/<ticker>.jsonl`    | For each listed day, the token's state at those two blocks, or `unknown`                                                                                                                                                                |

- The settling block is the earliest one more than 300 s after the bell, because the contract settles no sooner and its
  guards read the token in that call. A pause or a multiplier change between the bell and that block counts.
- A round is visible in a block when its `updatedAt` is at or before the block's timestamp. The current phase is
  the highest one with a visible round, even when an older phase's aggregator wrote the last round.
- When a phase opened before the dataset starts, its round ids jump once, right after its opening round. The rounds in
  the gap exist on chain but were not collected: code that searches rounds by id must not take them for missing.
- A token-day in `missed` must not be listed. It has no token line, and no close bounds the next day's reference. Only synthetic
  data can have any.
- Prices are token prices, as the feed writes them: share price times the token's multiplier. A share split does not
  move them. No price is ever multiplied by a multiplier.

`verifyDataset` checks the manifest, which has no hash of its own: at least one ticker, none twice, every value present
and within the contract's limits, and only paths inside the dataset. It recomputes every hash. Then it checks what a hash
cannot show: gaps in the round ids, days or blocks that are missing or out of place, and a ticker without a single
token-day. Rounds left out before a feed's earliest one or after its last one leave no gap, so the collector has to make
sure of those.

It also gives the number of token-days the dataset covers, and `verify` prints it. A step that compares results must fail
when it has fewer.

## The window

`windowEnding(iso, days)` takes the newest full trading days on or before a date; early closes, weekends and holidays do
not count. `launchWindowEnd` is 7 days before the launch date, or the full trading day before that. `rehearsalEnd` is the
newest day whose settle window has passed, so that none of its results can still change.

## The synthetic dataset

Twelve days (2026-11-17 to 2026-12-04) of three made-up tickers. SYNA covers the seconds around the bell, the tie bands
and the heartbeat; SYNB covers phase changes, listings after void days and a late listing after an overnight move; SYNC
covers a 3:1 split, two dividend steps, a missed day over which the token moves 5% and a refused listing. It is not market
data.

A day's reference is always the feed's latest round when the day is listed. The close of the trading day directly before,
when that day was listed and is not void, only bounds it: less than half of it, or more than twice, refuses the listing.

The results in `src/synthetic.ts` were worked out by hand, with the arithmetic next to each day. The tests replay the
files with `@closari/core` and compare. They also run wrong versions of each rule and check that exactly the days planted
for it change. When a test disagrees with a hand-written result, find out which of the two is wrong before changing
either.
