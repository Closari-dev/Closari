# Settlement replay

Checks, before launch, that the code settles the way the published rule says (M8 spec §6). A dataset holds the Chainlink
rounds, token states and blocks of a number of trading days. Two replays run on it, one with `@closari/core` and one
through the contracts, and every value they give for every token-day must be the same.

```
bun run replay generate         # write replay/datasets/synthetic
bun run replay verify [id]      # check one dataset, or all of them
bun run replay collect          # read a dataset from chain 4663
bun run replay run <id>         # every step below, in order
bun run replay reference <id>   # replay the dataset with @closari/core
bun run replay prepare <id>     # look up the round ids the keeper would settle with
bun run replay logic <id>       # replay it through the contracts (needs forge)
bun run replay compare <id>     # compare the two replays value by value
bun run replay fork <id>        # replay the launch stocks on an archive fork of the chain
bun run replay simulate <id>    # trade the dataset's days, and see what the pool gains or loses
bun run replay report <id>      # write replay/reports/<id>.md and .json
```

The steps take a profile after the id and write to `replay/out/<id>/<profile>/`, which git ignores. `production` (the
default) is the template that the factory is deployed with, at the configured budget. `launch` is the small profile of the
launch day: the strikes at 1.5% and the range, 140 USDG for each market. Both use each stock's configured volatility.

A collected dataset is about 2 MB for 30 days and stays out of the repository (`replay/datasets/20*/`). Its `manifest.json`
holds the sha256 of every other file, so the hash of that one file names the whole dataset. Two real days of one stock are
committed for the tests, in `replay/datasets/sample`.

## Collecting

```
bun run replay collect [--end <day>] [--days 30] [--tickers NVDA,TSLA] [--max-calls 5000] [--max-archive-calls 200]
```

Without options: the newest 30 full trading days and every ticker of `contracts/config/assets.4663.json`.

- Rounds and block times come from `RPC_4663`, or from the public RPC when it is not set. Token states come from
  `RPC_4663_ARCHIVE`, with one call per block for all tickers: two calls for each day. Without it they stay `unknown`.
- Calls go out one at a time with a pause after each. A failed call is tried again with growing waits. The run prints how
  many calls it made and stops at the limits. No URL is ever printed or stored.
- What was read is kept in `replay/out/<id>/collected.jsonl`. The same command goes on after an interruption, and a run
  with more tickers reads only what is new.
- A day is listed at the last block stamped at most 420 s after the bell before, and settled at the last block of the
  earliest second from 301 s after its own bell. The chain writes several blocks in a second: after the last one, every
  round with that `updatedAt` is there.
- The dataset goes to `replay/datasets/<id>` only when `verifyDataset` finds nothing wrong with it.

To run it where the repository is not installed, bundle it into one file and say where `replay/` is:

```
bun build apps/replay/src/cli.ts --target=bun --outfile=replay.js
REPLAY_ROOT=. bun replay.js collect
```

## The replays

- **Reference** (`src/reference.ts`): the rules come from core's functions. Tests pass wrong rules to it, to prove that the
  synthetic dataset would show each mistake.
- **Hints** (`src/prepare.ts`): the keeper's own `findCloseRound`, on the feed as the settling block sees it.
- **Logic** (`contracts/test/ReplayLogic.t.sol`): the real pool, router, staking, factory, markets and oracle, with a mock
  feed and a mock token per ticker. It reads the dataset's files itself and takes only the hints from here, so a mistake in
  this workspace cannot reach both sides. A round appears on its feed once the clock passes its `updatedAt`. When the hint
  settles nothing, it tries every round of the feed before it lets the day expire. Nobody trades in it.
- **Fork** (`contracts/test/fork/ReplayFork.t.sol`): the logic replay on an archive fork of chain 4663, with the real feeds
  and the real stock tokens. The system is deployed once and carried along while the fork rolls to each day's listing block
  and settling block. `bun run replay fork <id>` runs it for the launch stocks over the newest 5 days with both profiles. It
  needs `RPC_<chain>_ARCHIVE`; Base has a public one. forge talks to a relay on the same machine (`src/relay.ts`), which counts the archive calls of
  all runs together, stops at `--max-calls` (2,000) and keeps every answer about a past block in
  `replay/out/<id>/fork/answers.jsonl`, so a second run costs almost nothing.
- **Comparison** (`src/compare.ts`): fails on any difference, and when it compared fewer token-days than the dataset has.
  Where a token state is `unknown`, both replays go on with a token that does nothing, and the comparison says on how many
  token-days the corporate-action and pause guards were not measured.

## Datasets from Base

`bun run replay collect --chain base` reads Chainlink's proxies on Base (8453), the multiplier from Coinbase's token and the
pause from Coinbase's registry, at the blocks of each day. Base's public RPC answers for old blocks too; `RPC_8453` and
`RPC_8453_ARCHIVE` take its place when they are set. The replays and the report of such a dataset name the chain and its coin.
Only the launch profile is reported.

- **2026-12-21-base-launch-30:** the launch's six stocks, the 30 trading days that `launch:check` asks for with a launch on
  2026-12-28: `--id 2026-12-21-base-launch-30 --end 2026-12-21 --days 30`.
- **2026-12-23-base-launch** and **2026-12-23-base-launch-30:** the launch's six stocks, 95 and 30 trading days: `--id <name> --end
  2026-12-23 --days <95 or 30> --max-calls 6000 --max-archive-calls 600`. The launch's report is made from the second one with
  `--beside 2026-12-23-base-launch`, so that it also says what the longer window gave.
- **2026-12-23-base:** NVDA and TSLA, 95 trading days from 2026-08-10:
  `--tickers NVDA,TSLA --end 2026-12-23 --days 95 --max-calls 6000 --max-archive-calls 600`. Their feeds began on 2026-08-03, but
  the proxies changed to their second phase between the bells of 2026-08-06 and 2026-08-07, while that phase had been
  writing since 2026-08-05. The replay takes the newest phase with a round as the current one, so the window begins after it.
- **2026-12-23-base-30:** NVDA and TSLA, the last 30 of those days, as `launch:check` asks: the same with
  `--id 2026-12-23-base-30 --days 30`. Its report is made with `--beside 2026-12-23-base`, so that it also says what the longer
  window gave.
- **2026-12-23-base-three:** NVDA, TSLA and PLTR, the 14 trading days that PLTR's feed has:
  `--id 2026-12-23-base-three --end 2026-12-23 --days 14 --max-archive-calls 200`.
- Until a version of the chain between 2026-09-07 and 2026-10-01 the tokens had a multiplier but could not announce a change
  of it. Those days are written as days without an announced change.
- forge does not have Base's stock tokens, so a fork replay needs mock tokens with the states of the dataset. The feeds are
  the real ones.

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
token-day. Rounds left out before a feed's earliest one or after its last one leave no gap. For collected data it
therefore also checks the edges of the collector's walk, and that in every listing and settling block the proxy gave the
same latest round as the dataset has.

It also gives the number of token-days the dataset covers, and `verify` prints it. A step that compares results must fail
when it has fewer.

## The profiles

`src/settings.ts` holds them. The report has a section for each of the first two.

- **launch**: the launch on Base with a pool of 100 USDC. NVDA, TSLA, AMZN, GOOGL, INTC and MSTR, one ABOVE market a stock with its
  strike at the listing's price, 2 USDC each, no RANGE market. The report of the old chain was made with NVDA, TSLA and PLTR at 3 USDG.
- **production**: the template that the factory is deployed with, six strikes and the range, 2,000 USDG each, every stock.
- **nine**: three markets a stock, the strikes at 1.5% and the range, 140 USDG each. For a larger pool.

## The simulation

`bun run replay simulate <id> [launch|production|nine] [--opening 100] [--below 69] [--to 100]` lets one skilled trader trade every market of the
dataset's days from the listing until the session opens. He sees every feed round at once and moves each price to the fair
one whenever that pays after fees and gas. The rules are `LMSRMarket`'s, and every market is booked with core's exact cost
function. It prints the pool's result by day, how long a pool of a given size could have listed, the top-ups it needed
when it is filled up to `--to` whenever it is under `--below` after a day, and the budget gate: no market
may be able to cost more than its budget, at any moment and whatever the result.

It is a simulation on days that are over and says nothing about other days. It leaves out that the token trades around the
clock while the feed moves in steps of 0.5%, that there are several traders, and traders who aim at a void market.

## The report

`bun run replay report <id>` writes every gate of M8 spec §6.6 with its value, limit and result, for the launch profile and
for the production one. The budget gate comes from the simulation. Run both profiles before it. A gate without data is "not measured" and does not pass. The report
names the dataset by the hash of its `manifest.json` and the contracts by the git tree of `contracts/src`. It refuses to run
on uncommitted code, and does not count a replay that ran on other contracts or data.

**The limit for ABOVE markets in the tie zone.** Production and `nine` have a fixed one, 8% and 10%, and never a looser one
than `tieRule` gives. The launch profile has `tieRule` alone (`src/settings.ts`): the share that the volatility model expects
of the template, plus two standard errors for the number of markets, rounded up to a whole percent. That was decided on
2026-12-24, after the window to 2026-12-21 had shown 12.4% against the 10% of before, and the report says so.

## The precision of a settlement price

`bun run apps/replay/src/precision.ts <dataset id>...` compares each close round with the exchange's official close, says how
often the two lie on different sides of the strike, and lists every short dip or spike of the feeds. The official closes are read
from files in `replay/out/closes` and never stored in the repository; the script's opening lines say how to get them. The
figures for Base are in `docs/measurements/2026-12-25-base-feeds.md`.

`bun run apps/replay/src/tie-rate.ts <dataset id>...` counts on five years of closes how often a strike at the price ends in a
tie, and compares that with the datasets. The record is in the same file.

## Datasets are not in git

So nobody else can repeat a report until its datasets are attached to a GitHub release. The report for a launch on
2026-12-28, `replay/reports/2026-12-21-base-launch-30.md`, has two:

|                               | `2026-12-21-base-launch-30`                                        | `2026-12-23-base-launch`                                           |
| ----------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| What it is                    | the report's 30 trading days                                       | the 95 trading days that the report names beside them              |
| File on the release           | `closari-replay-2026-12-21-base-launch-30.tar.gz`                  | `closari-replay-2026-12-23-base-launch.tar.gz`                     |
| Size                          | 159,832 bytes, unpacked 1.1 MB                                     | 323,813 bytes, unpacked 2.3 MB                                     |
| sha256 of the file            | `6730d11fa3df4a29946582be859812c0a29ebade8874a09c57ce8431adf05b4c` | `729797a9090a8494fd72e7635d19324df17d531361066358f4f9ab805cd6f62c` |
| sha256 of its `manifest.json` | `fcc9eb1eec0e85a9ab50eba1da9a38ccccc1d1e7d4e985b19ef32bf8c43b3420` | `125484df9589f83a69112b2eac6b2bc8ee48916b9c9b926dfc019cfbc1667ac1` |

A second report, `replay/reports/2026-12-23-base-launch-30.md`, is the one for a launch on 2026-12-30, if the launch has to move. Its own
dataset is `2026-12-23-base-launch-30` (`closari-replay-2026-12-23-base-launch-30.tar.gz`, 156,505 bytes, sha256
`7968ac76aa013961a025e9a579c0a8d533a066b814eb6a867d115cb732b22b62`, its manifest
`7c30c84a028ffe87728f5867276156593ff158e8de29339df8259e3248fde014`); the 95 days are the same. The steps below hold for it with that name.

The hash of the manifest counts: the report names it, and the manifest holds the hash of every other file. The hash of the packed file
can differ with another version of `tar` or `gzip`. The datasets hold only what was read on the chain and Closari's own calendar: rounds,
token states, blocks and session times. The exchange's closing prices are not ours to publish, so they are not in them.

### Repeating the report

In a fresh clone at the commit that added the report, or a later one with the same `contracts/src`, with both files from the release in
its root. It needs `bun`, Foundry
and, for the replay on a fork, an archive RPC of Base: without `RPC_8453_ARCHIVE` it uses Base's public one, about 650 calls in five
minutes.

```
git submodule update --init --recursive
bun install --frozen-lockfile
tar -xzf closari-replay-2026-12-21-base-launch-30.tar.gz -C replay/datasets
tar -xzf closari-replay-2026-12-23-base-launch.tar.gz -C replay/datasets
sha256sum replay/datasets/2026-12-2*-base-launch*/manifest.json
bun run replay verify 2026-12-21-base-launch-30
bun run replay simulate 2026-12-23-base-launch launch
bun run replay run 2026-12-21-base-launch-30 launch
bun run replay fork 2026-12-21-base-launch-30
bun run replay report 2026-12-21-base-launch-30 --beside 2026-12-23-base-launch
git diff replay/reports
```

`verify` says `ok, 180 token-days`. `simulate` prints the pool's result that depositors are shown. `run` and `fork` end with `no
difference`. The report is then written over the one in the repository, and `git diff` shows one changed line in each of its two files: the
commit that the contracts were taken from. Its hash is therefore another one than the signed one, which is of the file as committed.

### Attaching them to a release

In Git Bash or on Linux, at the root of the repository, with `<tag>` for the release's tag. The options keep the names of this computer's
accounts and its file times out of the archives.

```
for id in 2026-12-21-base-launch-30 2026-12-23-base-launch; do
  bun run replay verify $id
  tar --sort=name --mtime='2026-12-26 00:00Z' --mode='u=rw,go=r,a+X' --owner=0 --group=0 --numeric-owner -cf - \
    -C replay/datasets $id | gzip -9n > closari-replay-$id.tar.gz
  tar -xzOf closari-replay-$id.tar.gz $id/manifest.json | sha256sum
done
gh release upload <tag> closari-replay-2026-12-21-base-launch-30.tar.gz closari-replay-2026-12-23-base-launch.tar.gz
```

The two hashes that this prints must be the ones of the manifests above. Without `gh`: on GitHub, Releases, the release of the tag, Edit,
add the files, Update release. Do not commit the two archives.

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
