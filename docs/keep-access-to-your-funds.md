# Keep access to your funds (if the Closari service stops)

Closari's contracts hold your USDC, your market shares and your pool shares. The website, the API, the relayer, the keeper and the MCP server are conveniences. If every one of them stops, you can still reach your funds with a wallet and an RPC for the chain. This page says how.

The contracts are on Base (chain id 8453) since 2026-12-27, block 75941278. Compare every character of an address with this page or with the README:

| Contract on Base (8453) | Address |
|---|---|
| The factory (start here) | [`0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F`](https://basescan.org/address/0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F) |
| The house pool | [`0x3b1f4077688B5990e36C490944020911D1D0E4Ca`](https://basescan.org/address/0x3b1f4077688B5990e36C490944020911D1D0E4Ca) |
| The settlement oracle | [`0xFa2d13A49691a79DC56134523Fe251848D9d74AC`](https://basescan.org/address/0xFa2d13A49691a79DC56134523Fe251848D9d74AC) |
| The fee router | [`0x28A8D9D7Fb2FFAE7488814E6C5E6F0ef4D5d1a20`](https://basescan.org/address/0x28A8D9D7Fb2FFAE7488814E6C5E6F0ef4D5d1a20) |
| The timelock | [`0xDDA096E6FE1c8A41F11D1D5bbc591727c15aB9AE`](https://basescan.org/address/0xDDA096E6FE1c8A41F11D1D5bbc591727c15aB9AE) |
| The trading calendar | [`0xBE625aAb3Dbe3463f5D4A66BAFAA3DF183A9feF8`](https://basescan.org/address/0xBE625aAb3Dbe3463f5D4A66BAFAA3DF183A9feF8) |
| The list of stocks | [`0x66a464067856058544A65d877051B816342D263C`](https://basescan.org/address/0x66a464067856058544A65d877051B816342D263C) |
| The staking contract | [`0x73c5cCc0D6b434E12878851Da70f1a67418000e7`](https://basescan.org/address/0x73c5cCc0D6b434E12878851Da70f1a67418000e7): reserved, no contract is there until $CLSR staking opens |

| Stock | Closari's reader contract, the `token` in our contracts |
|---|---|
| NVDA | [`0x799cb8482a973a0dc92e114880353549e379B8A5`](https://basescan.org/address/0x799cb8482a973a0dc92e114880353549e379B8A5) |
| TSLA | [`0xFb752B5510921F0Fa96A2Ad152E9882B1887635f`](https://basescan.org/address/0xFb752B5510921F0Fa96A2Ad152E9882B1887635f) |
| AMZN | [`0xBd73F0e3E671d7C3bB7DB3B576E700FFB8E76E27`](https://basescan.org/address/0xBd73F0e3E671d7C3bB7DB3B576E700FFB8E76E27) |
| GOOGL | [`0x3876FAca710bF84F5Cb37eCD402475D201E79009`](https://basescan.org/address/0x3876FAca710bF84F5Cb37eCD402475D201E79009) |
| INTC | [`0xCcaa79Bab833924ABC02D85D3D47475006509A48`](https://basescan.org/address/0xCcaa79Bab833924ABC02D85D3D47475006509A48) |
| MSTR | [`0x0E6264CC44881AcA689dD24d005De3891846598B`](https://basescan.org/address/0x0E6264CC44881AcA689dD24d005De3891846598B) |

In what follows `<repo>` is the folder with your copy of the repository, and `<rpc url>` is a node of Base (see "Which node" below).

## What Closari cannot do

- **Closari holds no recovery power over your funds.** No role can move your funds or stop a claim, no contract is upgradeable, and there is no account at Closari that can pay you out, reverse a trade or restore access.
- **Closari cannot restore a lost wallet key or seed phrase.** The contracts pay the address that owns the position. Whoever controls that address's key controls the funds. If the key is lost, nobody can move them, including Closari.
- **Closari cannot undo a sent transaction.** Check an amount and an address before you send.

## What the guardian and the timelock can do

Two roles can act on the contracts: the timelock, held by a multisig, and the guardian. A change through the timelock waits before it takes effect: 1 hour during the launch period, 48 hours after it. The delay in force is `minDelay()` on the timelock contract, in seconds, and the pool page shows it. A short delay leaves you less time to withdraw before a change. Each contract has its own immutable timelock address, set when it is deployed. Only the factory has a guardian. This is everything they can do, from the contract code.

Closari's contracts are made for Base (chain id 8453). Use an RPC for that chain.

**The guardian** (`MarketFactory`, `onlyGuardian`) belongs to the Closari team, which has its own money in the pool. It can void a market before its trading ends, at average prices, as the list says; Closari publishes every such void with its reason in [the list of guardian voids](guardian-voids.md).

- `guardianVoid(market, reasonHash)` voids one market, and only before that market's trading ends (`haltTs`, when that day's US session opens, 9:30 ET). After that it reverts. A guardian void is meant for an unscheduled closure, but the contract does not check the reason: it stores only a hash of it in the `GuardianVoided` event. Positions in a voided market are paid at the market's void prices, not at 1 USDC per winning share. For a guardian void the void price of an outcome is its time-weighted average price from the market's listing to the moment of the void. If a window has zero length (a void in the block of the listing), every outcome pays the outcome's starting price when the market was listed (its prior). The fees you paid in that market are refunded on top of that. A void does not pay back what you spent: it pays the void prices.
- `setListingPaused(bool)` stops new listings. Markets already listed keep trading and settling.
- `setSkip(tokens, dayIds, skip)` skips the listing of a chosen stock token on a chosen day.

**The timelock** (`onlyTimelock`) changes parameters, each within a hard cap in the code:

- the market template (strikes and range edges), the fees copied into new markets (base at most 2.00%, ramp at most 5.00%) and the listing bounty (at most 5 USDC), all in the factory;
- the settlement bounties (each at most 5 USDC);
- the house pool's limits: the per-market budget and reserve caps, and the exit fee on instant withdrawals (at most 1.00%; queued withdrawals pay none);
- the staking tiers, the fee router's treasury address, the trading calendar (not for a day that already has markets) and the stock-token allow-list (each token's Chainlink feed, strike tick, tie band of 0.25% to 2.00%, budgets and volatility; a listed day keeps the values it was listed with);
- its own delay: a change can shorten it, down to nothing, and that change has to wait out the delay in force.

**Neither role can move your funds or block a claim.** Neither can transfer your shares, take your USDC, take your pool shares or your stake, change the fee schedule of a market that is already listed (fees are copied into a market when it is listed; the one live setting is the timelock's staking tiers, which change the staking fee discount within each market's base fee), or stop `claim`, `sell` (before trading ends), `withdrawInstant`, `requestWithdraw`, `claimWithdrawal` or `unstake`. The one effect on a position is the guardian's void, described above, and it is possible only before trading ends.

**What the timelock can still decide.** The owner multisig can choose the price feed for days that are not listed yet, and whoever chooses the feed decides what those days settle on. The change waits for the delay in force and shows on the chain while it waits. A market that is already listed keeps its feed.

## If USDC freezes your wallet

USDC's issuer can freeze wallets and pause the token (this is in the README's "Honest boundaries"). A freeze limits one wallet. A pause stops USDC transfers for every account: while it lasts, `sell` and `withdrawInstant` revert and claims are deferred, and all of it works again when the pause lifts. If your wallet is frozen:

- A market claim that USDC refuses is **deferred, not lost**. The market emits `ClaimDeferred`, leaves your account unclaimed and keeps the USDC. Call `claim` again when the freeze ends.
- A queued pool payout that USDC refuses stays owed to you in `owedWithdrawal(receiver)`. Call `claimWithdrawal(receiver)` when the freeze ends. Anyone may call it, and the payout goes to the receiver.
- `sell` reverts while the seller's wallet is frozen, and `withdrawInstant` reverts while the receiver's wallet is frozen. Nothing is deferred in either case. Repeat the call after the freeze, or for `withdrawInstant` name a different receiver.
- A frozen wallet affects nobody else. One frozen wallet never blocks another account's claim.

## The exits

Every function below is on a contract you can call from any wallet. None needs Closari's permission or service.

| Contract | Function | Who may call | When |
|---|---|---|---|
| Market | `claim(account)` | Anyone. The payout goes to `account` | After the market resolved or voided, while `claimable(account)` is above zero. A resolved market pays 1 USDC per winning share. A voided market pays your shares at the void prices and refunds the fees you paid. Deferred claims are included |
| Market | `claimMany(accounts)` | Anyone | The same, for several accounts of one market in one call |
| Market | `sell(outcome, shares, minNet, deadline, builder)` | The share owner | While the market trades and before `haltTs`, when that day's US session opens (9:30 ET). It reverts while the token's multiplier or oracle state shows a pending corporate action. A very large sell that would push an outcome's price below the floor reverts `PriceOutOfBounds`: split it into smaller sells. `builder` can be the zero address |
| House pool | `withdrawInstant(shares, receiver, minAssets)` | The pool share owner | When free cash, after the queued requests that rank ahead, covers the amount. It pays at once, less the exit fee. `minAssets` is your floor. If others withdraw after a day's markets are listed, your share of that day's possible loss grows, up to your whole deposit |
| House pool | `requestWithdraw(shares, receiver)` | The pool share owner | Any time. The shares move into the pool and the request cannot be cancelled. It is paid in queue order, with no exit fee, once it has matured (see "Safety nets") |
| House pool | `claimWithdrawal(receiver)` | Anyone. The payout goes to `receiver` | While `owedWithdrawal(receiver)` is above zero |
| Staking | `unstake(amount)` | The staker | Any time, except while the CLSR token itself refuses transfers (a pause or a blocklist). Pending stake (still warming up) is taken before mature stake |

Notes.

- **The house pool.** Anybody can deposit USDC while deposits are open: `depositCap()` on the pool is the most that the whole pool may be worth with a new deposit, and 0 means closed. The Closari team's own address (`depositor()`) is not bound by it. The team can close deposits at once. It cannot stop a withdrawal. You can lose what you deposit, up to all of it: the pool takes the other side of every trade. Two ways lead out, as the table shows. `withdrawInstant` takes any amount and pays at once, less the exit fee, as far as the pool's free cash covers it. `requestWithdraw` has no fee and takes only shares that are worth at least `MIN_REQUEST()` at the current value (10 USDC); smaller holdings leave by the instant withdrawal. The site and the API ask for a deposit of at least 12 USDC; the contract does not.
- **Never call `deposit` yourself with `minShares` 0.** A deposit is priced at the best case of the open markets. Somebody can push their prices just before it, and a large part of the deposit then goes to those who are in the pool already. Use the site, or read `navInstant()`, `navDeposit()` and `totalSupply()` in one block and ask for at least 99.9% of `assets * totalSupply / navDeposit` shares, only while `navInstant()` is close to `navDeposit()`. That is the case after the day's settlement.
- **A freeze by the issuer of USDC.** If the issuer freezes the fee router or a market that was traded, the withdrawal queue, deposits and new listings stop while the freeze lasts, and a queued request cannot be cancelled. Instant withdrawals go on, as far as the pool's free cash covers them.
- From a market's halt until its result after the close, its shares can be neither sold nor claimed. That is about 6.5 hours on a full session day. If nobody settles the day, the safety nets below give the result.
- Shares in a market are tied to the address that bought them. `claim(account)` can be sent by anyone, but the USDC always goes to `account`.
- Contract amounts are in base units. USDC and pool shares have 6 decimals, so 1 pool share is `1000000`. The staked token has the decimals its own `decimals()` reports.
- Always read the market before you act: `state()` is 0 while trading, 1 when resolved and 2 when voided. `finalInfo()` gives the winner or the void prices.

## Finding the contract addresses

You need one address: the factory, `0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F`. Everything else comes from it, so a table that is out of date does not stop you.

| To find | Call or log on the factory |
|---|---|
| The house pool | `pool()` |
| The settlement oracle | `oracle()` |
| The staking contract | `staking()` |
| The markets of one stock on one day | `marketsOf(token, dayId)`. On Base, `token` is Closari's reader contract for the stock and not the token that Coinbase issues; a market's own `config()` gives the address, and the reader's `token()` gives Coinbase's (`marketsOf` gives a list in template order; address zero means that slot was not listed). `dayId` is the day number of the trading date, counted from 1970-01-01 |
| Every market ever listed | The factory's `DayListed(token, dayId, refPrice8, refRoundId, multiplier, markets)` logs. `isMarket(address)` confirms that an address is a market the factory made |
| The markets where you hold shares | The `Trade` logs of each market, filtered by the indexed `owner` topic, or `shares(you, outcome)` on each market from `DayListed` |

The pool's `USDG()` gives the address of USDC (the contracts were originally written for another coin, and this function kept its name), and the staking contract's `token()` gives the CLSR token.

Start reading logs at block 75941278, in which the deploy began. Before it there is nothing.

### Which node

Calling a function and sending a transaction work with any node of Base, such as `https://mainnet.base.org` or the one that your wallet has. **Finding your markets by their logs does not.** It needs a node that answers `eth_getLogs` over many blocks. On 2026-12-28 we tried it with seven public nodes of Base. **Only `https://base-rpc.publicnode.com` worked.** `https://mainnet.base.org`, Base's own, refuses event logs, and with the other five the recovery server below could not read the chain. Your wallet can use any of them, because it needs no event logs.

That one keeps logs for some months and not for ever. For older ones, or if it stops, take a node with a key of your own from any provider that gives event logs of old blocks. Without any logs you still get there: read `marketsOf(token, dayId)` for each day on which you traded, with the readers in the table above.

## Safety nets: settlement and payouts without the keeper

The keeper normally lists days, settles each day's close from its Chainlink round and settles markets. It is a convenience. Each step is permissionless once its condition holds, so anyone can finish a day. The keeper also sends claims for traders, but not the small ones: what is below its minimum (0.10 USDC unless the operator sets another) waits in the market, and you can claim it yourself at any time. Claims never expire.

| Contract | Function | Who may call | When |
|---|---|---|---|
| Settlement oracle | `settleClose(token, dayId, roundId)` | Anyone. No fee and no price data: `roundId` names a Chainlink round, which the oracle checks against the feed. The fee router credits the caller a close bounty as far as the bounty fund allows; the caller collects it with `claimBounty` | More than 5 minutes (300 s) after the session close (`closeTs`), until 2 hours (7,200 s) after it, while the day is not final. The day is final at once. `roundId` must be the last round of the token's Chainlink proxy (`clFeed` in the factory's `dayInfo(token, dayId)`) written at or before `closeTs`; any other id reverts. To find it, read `latestRoundData()` on the proxy and step back with `getRoundData(roundId)` until `updatedAt` is at or before `closeTs`. Round ids are `phase << 64 \| n`: if round 1 of the current phase was written after `closeTs`, look in the phase before it |
| Settlement oracle | `voidExpired(token, dayId)` | Anyone | When the day is not final and more than 2 hours (7,200 s) have passed since the session close. The day is then final as a void (`NO_PRICE`) |
| Settlement oracle | `settleMarkets(token, dayId, from, to)` | Anyone | Once the day's close is final. It resolves or voids the day's markets in the index range `from` to `to` (exclusive), skipping markets that are already final |
| Fee router (`router()` on the factory) | `distribute(market)` | Anyone | On a market that has resolved, before its `sweep`. It pulls the market's fee escrow and splits it. A voided market has no distribution: its fees are refunded in `claim`. A second call does nothing |
| Market | `sweep()` | Anyone | Once per market, after it resolved or voided. On a resolved market it reverts `FeesFirst` until `distribute(market)` has run. It sends the cash that claims do not need back to the house pool. Claims do not wait for it |
| House pool | `processQueue(maxItems)` | Anyone | While no market that has traded is still live (`tradedLiveMarkets()` is 0). It pays matured queued requests, starting with the oldest, while free cash covers each, and stops at the request it cannot cover. A request matures when the last traded market of the current window is swept (the pool's `windowOpenedAt` is reset when the count of live traded markets reaches 0), or 24 hours after it was made. Every market that traded must be swept before `processQueue` can run |

If nobody settles a day's close within 2 hours of the bell, `voidExpired` and `settleMarkets` void the day and every position is paid at the void prices. A market whose strike or range edge lies within the day's tie band of the settlement price (0.5% at launch) is void too. After such a tie, and after a dividend step, a split or another corporate action, the void price is each outcome's starting price when the market was listed, which no trade can move. Every other oracle void uses the 60-minute time-weighted average before trading ended. Settling needs no signed data: the rounds and their timestamps are public on the token's Chainlink proxy, and anyone with an RPC can read them. Closari's price is the Chainlink price at the bell, usually within 0.5% of the exchange's closing print, but not that print.

## Run the Closari MCP server locally in recovery mode

Recovery mode reads the contracts through a node of your choice and gives you **unsigned** transactions for the exits above. It needs no Closari API, no account and no key. It signs nothing and holds nothing: **your own wallet sends every transaction.**

1. Clone the repository and install its dependencies (Bun, at the version in `.bun-version`):

   ```
   git clone https://github.com/Closari-dev/Closari <repo>
   cd <repo>
   bun install --frozen-lockfile
   ```

2. Pick a node of Base (`<rpc url>`). **It has to give event logs, and most public ones do not:** see "Which node" above. `https://base-rpc.publicnode.com` works without a key. When the server answers `CHAIN_UNAVAILABLE` or "Chain not readable", try another node.

3. Add the server to an MCP client. The `--recovery` flag sets recovery mode, which never calls the Closari API:

   ```json
   {
     "mcpServers": {
       "closari-recovery": {
         "command": "bun",
         "args": ["run", "<repo>/apps/mcp/src/stdio.ts", "--recovery"],
         "env": {
           "CLOSARI_RPC_URL": "https://base-rpc.publicnode.com",
           "CLOSARI_FACTORY": "0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F",
           "CLOSARI_START_BLOCK": "75941278"
         }
       }
     }
   }
   ```

   A stdio server cannot be attached to: the MCP client starts it. If your client can set a working directory, you can use `"command": "bun"`, `"args": ["run", "mcp:recovery"]` with the working directory set to `<repo>` and the same `env`. To check that the server starts, run it from the repository root with the three variables in the environment (it waits for a client on stdin; stop it with Ctrl+C):

   ```
   CLOSARI_RPC_URL=https://base-rpc.publicnode.com CLOSARI_FACTORY=0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F CLOSARI_START_BLOCK=75941278 bun run mcp:recovery
   ```

   `CLOSARI_RPC_URL` and `CLOSARI_FACTORY` are required in recovery mode. `CLOSARI_START_BLOCK` is optional and defaults to 0. Set it to the block above: from block 0 a public node takes very long or refuses. Keep the RPC URL private, since it can hold a provider key. The server never logs it.

4. Ask the client for what you need. In recovery mode these tools work:

   | Tool | What it gives |
   |---|---|
   | `closari_recovery_info` | The mode, the contracts found from the factory, the block range scanned, every exit above and the safety nets. With an `account`, what that account can exit now |
   | `closari_get_positions` | Your positions, what you can claim now, your pool shares and your stake, read from the chain |
   | `closari_build_claim` | One `claim(account)` transaction per market where you have USDC to claim |
   | `closari_build_lp_claim` | `claimWithdrawal(receiver)` when the pool owes the receiver USDC |
   | `closari_build_lp_withdraw` | `withdrawInstant` (kind `instant`) or `requestWithdraw` (kind `queued`) for your pool shares |
   | `closari_build_trade` | A sell on a market that still trades (side `sell`). Buys are refused in recovery mode |
   | `closari_build_unstake` | `unstake(amount)` on the staking contract |

   With `CLOSARI_MODE=recovery`, every other tool answers `RECOVERY_UNSUPPORTED`. A tool result that was built from the chain starts with "[recovery mode]".

5. Each build tool gives a transaction with `to`, `data` and `value`. Review it, then send it from your own wallet (use a wallet or tool that can send a transaction with custom data, or sign it with your own script). Nothing is sent until you do it.

If you set `CLOSARI_MODE` to `auto` (the default) and also give the RPC and the factory, the server uses the Closari API while it answers and moves to the chain when it does not. `recovery` never calls the API. `api` uses the API for every tool that has an API path; it reads the chain only for the two chain-only tools and, when the chain is configured, for the pool's share decimals in an LP withdrawal and for the Chainlink feed that `closari_get_settlement` checks a record against.

## Do the same with a wallet or a block explorer, without the MCP

Every exit is a normal contract call. On a block explorer's "Write contract" page (or in any wallet that can call a contract), connect your wallet and:

1. Open the factory at `0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F`. Read `pool()` and `staking()`, and `marketsOf(token, dayId)` for the day you traded.
2. **Claim a market payout.** Open the market address. Read `state()`: it must be 1 (resolved) or 2 (voided). Read `claimable(<your address>)`. If it is above zero, write `claim(<your address>)`.
3. **Sell before trading ends.** On a market that still trades, read `shares(<your address>, outcome)`, read `quoteSell(outcome, shares, <your address>)` for the gross amount and the fee, then write `sell(outcome, shares, minNet, deadline, 0x0000000000000000000000000000000000000000)`. Set `minNet` below the quote's gross less its fee, and `deadline` to a Unix time before `haltTs`.
4. **Pool shares.** On the pool, read `balanceOf(<your address>)`. For an instant exit, check `freeCash()` and `queuedAssetsEstimate()` and write `withdrawInstant(shares, receiver, minAssets)`. Otherwise write `requestWithdraw(shares, receiver)`. When the pool owes you, read `owedWithdrawal(<receiver>)` and write `claimWithdrawal(<receiver>)`.
5. **Stake.** On the staking contract, read `matureOf(<your address>)` and `pendingOf(<your address>)`, then write `unstake(amount)`.
6. **Finish a day nobody settled.** Use the safety-net table above, in this order: on the settlement oracle (`oracle()` on the factory) call `settleClose` within the settle window (from more than 5 minutes until 2 hours after the close; an earlier call reverts `TooEarly`), or `voidExpired` after it, and then `settleMarkets`; then on the fee router (`router()` on the factory) call `distribute(market)` for each resolved market; then call `sweep()` on each market; then call `processQueue(maxItems)` on the pool. Every market that traded must be swept before `processQueue` runs, and a resolved market cannot be swept before its `distribute`.

A transaction that the contract refuses fails with a named error. The error name tells you what the contract needs (for example `NotFinal` for a claim before the market is final, or `Halted` for a sell after trading has ended).
