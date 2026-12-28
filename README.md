<p align="center">
  <img src="apps/site/src/folded-c.svg" alt="Closari folded C" width="104">
</p>

<h1 align="center">CLOSARI</h1>

<p align="center">
  <b>Yes/no markets on where tokenized stocks close, made for Base.<br>
  Settled automatically after the bell, in USDC.</b>
</p>

<p align="center">
  <a href="https://github.com/Closari-dev/Closari/actions/workflows/ci.yml"><img src="https://github.com/Closari-dev/Closari/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/status-launch-2e8b57" alt="Status: launch">
  <img src="https://img.shields.io/badge/deployed-2026--12--27-2e8b57" alt="Deployed on 2026-12-27">
  <img src="https://img.shields.io/badge/chain-Base%208453-23375a" alt="Base 8453">
</p>

> [!IMPORTANT]
> **Deployed on Base on 2026-12-27, first trading day 2026-12-28.** The contracts have not had an external
> review yet, and you can lose everything that you put in. The website in this repo is a paper-trading terminal with
> illustrative prices by default; a separate build connects a wallet to the network it is configured for. The fees, sizes
> and strikes below can change for new markets.

---

## What it is

Every trading day Closari lists a fresh set of markets on where tokenized stocks on Base will
close. Each market asks whether the token will close above its price at listing, or not. An
always-on market maker quotes every market, so there is no order book to wait on. More than five minutes after the bell, a
published formula settles each market from the token's Chainlink price feed: the Chainlink price at the bell, usually
within 0.5% of the exchange's closing price. Each winning share pays **1 USDC**.

| | |
|---|---|
| **Underlying** | Tokenized stocks that Coinbase issues on Base. At launch: NVDA, TSLA, AMZN, GOOGL, INTC and MSTR (as NVDAc, TSLAc and so on). Closari reads their price and multiplier only. The paper terminal has a list of its own: twelve stocks and funds |
| **Markets per day** | At launch one for each of the six stocks: does the token close above its price at listing, rounded to 0.50, or to 0.10 for INTC and MSTR? The contracts can also list more strikes and a range ladder; the paper terminal shows that larger template, with 7 markets per token |
| **Size at launch** | A pool of 100 USDC from the team, open to others up to a cap, and 2 USDC for each market. That is a small first launch: small trades only |
| **Trading** | Around the clock from listing until **9:30 ET**, when the US market opens on that day. The result comes after the close: the bell is at **16:00 ET** and settlement opens at **16:05 ET** |
| **Price** | Each outcome trades from 0.001 to 0.999 USDC. The price is the market's **implied chance** |
| **Settlement** | Formula only: no votes, no committees, no discretion |
| **Collateral** | USDC in, USDC out. Payouts are claim-based, so one frozen wallet never blocks anyone else |

<!-- contracts -->
## Contracts on Base (8453)

| Contract | Address | |
|---|---|---|
| `MarketFactory` | [`0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F`](https://basescan.org/address/0xCF861E21BFc179Fc1F8bBFed3C20f25f8576A52F) | Lists the days and makes the markets. Every other address can be read from it |
| `LMSRMarket` | [`0x6465f32B4F23aCC78C339B99b1ff4cF5A3764B2B`](https://basescan.org/address/0x6465f32B4F23aCC78C339B99b1ff4cF5A3764B2B) | The code that every market is a copy of; not a market itself |
| `SettlementOracle` | [`0xFa2d13A49691a79DC56134523Fe251848D9d74AC`](https://basescan.org/address/0xFa2d13A49691a79DC56134523Fe251848D9d74AC) | Settles a day from the Chainlink round at the bell |
| `HousePool` | [`0x3b1f4077688B5990e36C490944020911D1D0E4Ca`](https://basescan.org/address/0x3b1f4077688B5990e36C490944020911D1D0E4Ca) | The pool behind the markets, and its shares |
| `FeeRouter` | [`0x28A8D9D7Fb2FFAE7488814E6C5E6F0ef4D5d1a20`](https://basescan.org/address/0x28A8D9D7Fb2FFAE7488814E6C5E6F0ef4D5d1a20) | Splits the fees and pays the bounties |
| `ExchangeCalendar` | [`0xBE625aAb3Dbe3463f5D4A66BAFAA3DF183A9feF8`](https://basescan.org/address/0xBE625aAb3Dbe3463f5D4A66BAFAA3DF183A9feF8) | Trading days and bell times |
| `StockTokenAllowList` | [`0x66a464067856058544A65d877051B816342D263C`](https://basescan.org/address/0x66a464067856058544A65d877051B816342D263C) | Which stocks can be listed, and from which price feed |
| `StockViews` | [`0x4bA83A6360A40Fb108804A4b872D15E1F3cddb5a`](https://basescan.org/address/0x4bA83A6360A40Fb108804A4b872D15E1F3cddb5a) | Makes the view of each stock token |
| `Timelock` | [`0xDDA096E6FE1c8A41F11D1D5bbc591727c15aB9AE`](https://basescan.org/address/0xDDA096E6FE1c8A41F11D1D5bbc591727c15aB9AE) | Every change of a setting waits here |
| `MarketSettlement` | [`0x3dA626A11b1550B63da6fF2d08336580f11f06Eb`](https://basescan.org/address/0x3dA626A11b1550B63da6fF2d08336580f11f06Eb) | Library of the markets |
| `PriorMath` | [`0x612d2b0995Cf8365DD01e68b75Fe0b5417EE6a06`](https://basescan.org/address/0x612d2b0995Cf8365DD01e68b75Fe0b5417EE6a06) | Library of the factory |
| `ClsrStaking` | [`0x73c5cCc0D6b434E12878851Da70f1a67418000e7`](https://basescan.org/address/0x73c5cCc0D6b434E12878851Da70f1a67418000e7) | Reserved address: no contract is there until $CLSR staking opens |
| `StockView` of NVDA | [`0x799cb8482a973a0dc92e114880353549e379B8A5`](https://basescan.org/address/0x799cb8482a973a0dc92e114880353549e379B8A5) | What the contracts and their events call the token of NVDA. It holds nothing, and answers for Coinbase's token [`0xb20000000000000000000078ee7ce2fE4908108C`](https://basescan.org/address/0xb20000000000000000000078ee7ce2fE4908108C) |
| `StockView` of TSLA | [`0xFb752B5510921F0Fa96A2Ad152E9882B1887635f`](https://basescan.org/address/0xFb752B5510921F0Fa96A2Ad152E9882B1887635f) | What the contracts and their events call the token of TSLA. It holds nothing, and answers for Coinbase's token [`0xb2000000000000000000001e800a7f5189430cD0`](https://basescan.org/address/0xb2000000000000000000001e800a7f5189430cD0) |
| `StockView` of AMZN | [`0xBd73F0e3E671d7C3bB7DB3B576E700FFB8E76E27`](https://basescan.org/address/0xBd73F0e3E671d7C3bB7DB3B576E700FFB8E76E27) | What the contracts and their events call the token of AMZN. It holds nothing, and answers for Coinbase's token [`0xb200000000000000000000d9192b6B456483C2E8`](https://basescan.org/address/0xb200000000000000000000d9192b6B456483C2E8) |
| `StockView` of GOOGL | [`0x3876FAca710bF84F5Cb37eCD402475D201E79009`](https://basescan.org/address/0x3876FAca710bF84F5Cb37eCD402475D201E79009) | What the contracts and their events call the token of GOOGL. It holds nothing, and answers for Coinbase's token [`0xb2000000000000000000002D0BA3164cc74f58B7`](https://basescan.org/address/0xb2000000000000000000002D0BA3164cc74f58B7) |
| `StockView` of INTC | [`0xCcaa79Bab833924ABC02D85D3D47475006509A48`](https://basescan.org/address/0xCcaa79Bab833924ABC02D85D3D47475006509A48) | What the contracts and their events call the token of INTC. It holds nothing, and answers for Coinbase's token [`0xB2000000000000000000004AFF16039bA04bdFBc`](https://basescan.org/address/0xB2000000000000000000004AFF16039bA04bdFBc) |
| `StockView` of MSTR | [`0x0E6264CC44881AcA689dD24d005De3891846598B`](https://basescan.org/address/0x0E6264CC44881AcA689dD24d005De3891846598B) | What the contracts and their events call the token of MSTR. It holds nothing, and answers for Coinbase's token [`0xb2000000000000000000004884b426556b92883d`](https://basescan.org/address/0xb2000000000000000000004884b426556b92883d) |

The record of the deploy, with the transactions and the commit, is
[`contracts/deployments/8453.json`](contracts/deployments/8453.json).
<!-- /contracts -->

## <img src="apps/site/public/chapter-icons/how-it-works.webp" width="36" align="center"> Two market formats

**Close above a strike.** _"Will NVDA close above $187.00 today?"_ The token stood at $187.19 when the day was listed. YES opens at
about 0.51, so the market puts about a 51% chance on YES. At launch size (2 USDC for a market), buying 2 YES costs 1.19
USDC plus the 0.25% launch fee of 0.0030 USDC, and moves YES to about 0.68: a small market moves with every trade, and
smaller orders pay closer to the price shown. A buy of 1 USDC moves it from 0.51 to about 0.65. In the last minute of
trading the 2-share buy pays up to 0.03 USDC in fees. If NVDA settles more than 0.5% above $187.00, the shares pay 2.00
USDC.

**A range ladder** (not in the launch). _"Where will TSLA close today?"_ Three buckets around the token's price when the day was listed,
**under $394 · $394–$406 · $406 and over**. The bucket the settlement price lands in pays 1 USDC per share.

Strikes are quoted per **token**, which is what the chain's price feeds track. One token tracks one share plus
reinvested dividends, so the two prices are close but not the same: in December 2026 one NVDAc stood for 1.00125 shares. The token price does
not move in a share split: after one, a token stands for several shares. The app shows the share-price equivalent next
to every strike.

## <img src="apps/site/public/chapter-icons/settlement.webp" width="36" align="center"> A trading day

| Day D (Eastern Time) | What happens |
|---|---|
| Once D−1 is settled | Anyone can list day D: the strike is the token's Chainlink price at that moment, rounded to 0.50. The last chance is just before 8:30 on day D, an hour before its trading ends |
| Until 9:00 | Trading around the clock, over a weekend too, at the base fee |
| 9:00 – 9:30 | The fee rises in a straight line, by up to an extra 2.50% |
| **9:30** | Trading ends as the US market opens, on early-close days too |
| 9:30 – 16:00 | The US session. Nobody can buy or sell; every position waits for the result |
| **16:00** | The bell. The last Chainlink round written at or before it sets the price |
| **After 16:05:00** | Settlement opens. The five-minute wait gives every round written by the bell time to show on the feed. Anyone settles the day (the keeper, or anyone for a bounty) by naming the last Chainlink round written at or before the bell; the contract checks the round and runs the corporate-action, pause, stale-feed and jump checks in the same call |
| Minutes later | Markets resolve or void, and winning shares become claimable at 1 USDC each. The keeper pays claims of 0.10 USDC or more by itself, as long as its gas money lasts. A smaller claim stays yours: claim it yourself at any time. |

**What "close" means here.** Closari's close is **its own settlement price**: the Chainlink price at the bell,
usually within 0.5% of the exchange's closing price (up to 1.37% off on Base so far). It is the last Chainlink round for the stock token written at or before 16:00 ET (13:00 on
early-close days), in token terms. It is _not_ the exchange's closing print. It can differ from the number quoted in
the news, usually by less than 0.5%, because the feed writes a new round only when the price moves 0.5%, or once a
day.

**When the close is almost exactly at the strike.** If the settlement price lands within 0.5% of the strike, nobody
wins: the market is void. Every share is paid at its opening price, about 0.50 USDC at launch, and the fees come back.
Whoever paid more loses the difference. About one market in six is likely to end this way, because its strike is close to the price at listing. On 95 trading days on Base it was 92 of 566 markets.

**When a market voids.** A market voids if a strike or range edge lies within 0.5% of the settlement price, if a
corporate action touches the token, if the token's oracle is paused, if the feed's round is older than about a day
or jumps by a factor of 2 from the reference, or if nobody settles within two hours. After a tie or a corporate
action every share redeems at its **opening price**, which no trade can push; on any other void at its outcome's
**time-weighted price over the last 60 minutes of trading**. **Every fee paid in that market comes back**. This is not "your cost back". It is the rule that can never cost the pool more than the budget it
set aside. The guardian belongs to the Closari team, which has its own money in the pool; it can also void a market before its trading ends.
That is meant for an unscheduled exchange closure, but the contract does not check the reason. The void prices are then
the average over the market's whole trading life. Every such void is published with its reason in the
[list of guardian voids](docs/guardian-voids.md).

## <img src="apps/site/public/chapter-icons/liquidity.webp" width="36" align="center"> The house pool and fees

Every market is funded by one **house pool** of USDC. When a market opens, the pool sets aside a **budget**, which
is the most that market can ever cost the pool. The market maker (a fixed-b logarithmic market scoring rule) caps
the loss at `b · ln(1 ÷ p)`, where `p` is the lowest opening price of its outcomes, and Closari sets
`b = budget ÷ ln(1 ÷ p)`. At launch a market has 2 USDC. The NVDA market above opens at about 0.51 and 0.49, so it has
b ≈ 2.8 shares and can lose at most 2 USDC, whatever traders do. The six markets of a day can cost the pool 12 USDC at
most.

The Closari team started the pool. While deposits are open, anybody outside the blocked countries can add to it, up to
the cap. **Read this before you do:**

- You can lose money, up to all of it. The pool takes the other side of every trade.
- In our simulation of 95 past trading days on Base (10 August to 23 December 2026) with NVDA, TSLA, AMZN, GOOGL, INTC
  and MSTR, 2 USDC a market and one skilled trader, the pool lost money on 71 of the 95 days, and on average 2.18 USDC a
  day.
- The markets use up to 12 USDC a day of the pool, whatever its size. The rest lies unused in the contracts and brings
  in nothing.
- The open markets together can use at most 20% of the pool.
- With 1 hour of notice the team can raise the budgets, choose another price source and raise the exit fee to 1%. If
  the team's keys were stolen, up to 50% of the pool could be at risk in one day.
- A deposit can be worth less right after it is made, while trades are open, and is then often refused. The best time
  is after the day's settlement and before the next day's opening trade.
- The guardian, also the team, can void a market before trading ends; that can move money between traders and the
  pool.
- Whoever controls Coinbase's keys for a stock token could change its share ratio, or pause its price, shortly before the close and undo it again. The day could then settle on a wrong price. The contracts refuse only a price that is more than double or less than half the day's reference price. Closari's monitor raises an alert, but nobody can undo a settled day.
- If Base stops for a while, its clock can lie behind real time afterwards, and trades could then be made with knowledge of later prices. Closari pauses its own quotes while the clock is late, and the guardian can void the open markets before trading ends. This follows from a rule that Base documents; it is partly unproven.
- The address `0x73c5cCc0D6b434E12878851Da70f1a67418000e7` is kept for `$CLSR` staking, and no contract is there yet. The
  Closari team holds the key of the one account that can put a contract there, once: `0x77FffcF2C90c45af39E16455f38C668204CF056E`.
  Whoever has that key could put a false one there. It could take the tokens that people stake in it, and give traders of its
  choice up to 30% off the base fee. It cannot reach the money in the pool or in a market, and cannot stop a trade or a claim.
  The site, the API and the MCP server show staking only when the code there is the one that this repository names.
- The contracts have not had an external review yet.
- The team can close deposits at once. Nobody at Closari can switch off withdrawals. An instant withdrawal needs free
  cash in the pool, and a queued one waits until the day's traded markets are settled. Circle, the issuer of
  USDC, can freeze the pool's address, pause USDC for everybody and replace USDC's contract code.
- Once a market of the day has traded, deposits pause from 9:00 ET until the day's traded markets are settled.
- You can withdraw at once for a fee of 0.25%, as far as the pool's free cash covers it, or through the queue. A queued
  withdrawal has no fee and cannot be cancelled. It is paid, oldest first, when the day's traded markets are settled, or
  once 24 hours have passed and no traded market is open, as far as the pool's free cash covers it.
- A deposit is at least 12 USDC. A queued withdrawal must be worth at least 10 USDC at the current value; whoever
  holds less leaves by the instant withdrawal, with its 0.25% fee.
- Shares worth less than 10 USDC cannot be queued. When others have queued so much that the queue takes all of the
  free cash, whoever holds less has to wait until the evening's last settlement.

At launch the cap is 10,000 USDC for the whole pool, the team's 100 USDC included. The contract refuses a deposit
above it. The pool receives 80% of the trading fees and carries what traders win. It can lose on a day; a winning
share is paid all the same, from the USDC its own market holds. The pool page shows the size of the pool, its cap and
the room left, what is reserved, the most a day can cost it and the measured result since the launch, losses included,
never a rate or a forecast.

A change to the contracts' settings (the pool's limits, the fees and sizes of new markets) waits in a timelock before it
takes effect: 1 hour during the launch period, 48 hours after it. The pool page shows the delay in force, read from the
chain.

| Fees | |
|---|---|
| Base fee | 0.25% of trade value during the launch period, on buys and sells. The plan is 0.50% from two weeks after the first trading day on, for the markets listed after the change |
| Extra fee | On top of the base fee: from 9:00 ET, rises in a straight line to 2.50% when trading ends at 9:30 ET |
| Hard caps in code | Base ≤ 2.00%, ramp ≤ 5.00% |
| On a void | All fees paid in that market are refunded |
| Fee split (fixed in code) | 80% house pool · 10% treasury · 5% settlement bounties · 5% builder rebates |

**$CLSR** is a utility token for access and fee discounts only (10 / 20 / 30% off the base fee). It is never a claim
on fees, revenue or pool assets, and it is never needed to trade.

## <img src="apps/site/public/chapter-icons/technology.webp" width="36" align="center"> Architecture

```mermaid
flowchart LR
    subgraph chain["Base (8453)"]
        TL["Timelock (1 h at launch, then 48 h)<br/>multisig"] --> CAL[ExchangeCalendar]
        TL --> AL[StockTokenAllowList]
        TL --> MF[MarketFactory]
        AL -- "code hash" --> SV["StockView<br/>one for each stock"]
        SV -- multiplier --> ST[("Coinbase's stock tokens")]
        SV -- "price paused?" --> RG[("Coinbase's oracle registry")]
        CAL --> MF
        MF -- "clones per token and day" --> MK[LMSRMarket]
        MF -- allocate budget --> HP[HousePool]
        MK -- fees --> FR["FeeRouter 80/10/5/5"]
        FR --> HP
        SO[SettlementOracle] --> MK
        SO -- "round at the bell" --> CL[Chainlink proxy]
    end
    subgraph svc["Services (Bun)"]
        K[keeper] --> MF
        K --> SO
        IX[indexer] --> API["public API + MCP"]
    end
    API --> APP["Web app · agents"]
```

Design rules: no upgradeable contracts; no role can move anybody's funds or stop a claim; and every state change
(listing, settling, claiming) is permissionless. What the team's roles can still do is under
[Honest boundaries](#honest-boundaries). The keeper is a convenience, not a dependency. Agents are first-class
users: a public API and an MCP server let them read markets, quote, build and relay trades, and claim, while signing
with their own keys.

## The website

`apps/site` is one codebase with two modes, chosen when it is built.

**Paper mode (default).** `bun run site:build` produces the paper-trading preview. Prices and fills are
illustrative and labelled as such, and the build makes no API or RPC request.

**Live mode.** A build with network config adds a wallet-connected app on top of the same site: the terminal reads
markets and quotes from the public API, checks the quote on chain at send time, and sends trades from the user's own
wallet (injected wallets discovered through EIP-6963). Signed orders can be relayed or sent from the wallet, never
both. The config is read at build time:

| Variable | Meaning |
|---|---|
| `VITE_CLOSARI_API_URL` | Base URL of the public API (M5a) |
| `VITE_CLOSARI_CHAIN_ID` | Chain id: `31337` for a local devnet, `8453` for Base |
| `VITE_CLOSARI_RPC_URL` | JSON-RPC URL used for chain reads. For Base: `https://base-rpc.publicnode.com` |
| `VITE_CLOSARI_RPC_FALLBACK_URL` | Optional. A second one, asked when the first gives no answer, and asked first about a transaction that was just sent. For Base: `https://mainnet.base.org`, which answers `null` for a hash that it does not know yet (the first one refuses it), allows 25 calls a second and serves no logs; the site reads no logs in the browser |
| `VITE_CLOSARI_FACTORY` | `MarketFactory` address |
| `VITE_CLOSARI_EXPLORER_URL` | Optional. Block explorer base URL. For Base it is `https://basescan.org` when nothing is set; on a devnet a transaction hash is then shown as text |
| `VITE_CLOSARI_BUILDER` | Optional. Builder address recorded on trades |
| `VITE_WALLETCONNECT_PROJECT_ID` | Reserved. WalletConnect is not wired in this milestone |

If any required value is missing or invalid the build is a paper build. `apps/site/env/devnet/.env.devnet` holds
loopback values for a local devnet; `bun run site:build:live` builds with it.

Pages in a live build: the terminal, **portfolio** (positions, fills, estimated and final P&L), **pool** (deposits
and withdrawals, its size and cap, what a day can cost it and its result), **staking** ($CLSR tiers and API keys), **settlements** (per-market settlement detail), **status**
(service state, halts and relay), and **stats**. Two pages are in every build, paper or live: **recovery** (keep
access to your funds: Closari never holds keys and cannot restore a lost one) and **if Closari stops** (each exit
that lives in the contracts, with the contract, function and who may call it). The network is shown in the header
("Local devnet · test tokens" or "Base"). The site sends a Content-Security-Policy built from the same
config; see `infra/README.md`.

    bun run site:build:live      # live build against the devnet config
    bun run site:e2e             # Playwright smoke on anvil with a stub of the M5a API (ports 18701-18703)

Official links: [x.com/closari_rh](https://x.com/closari_rh)

## Roadmap

| Milestone | Scope | Status |
|---|---|---|
| **M1** | Monorepo, CI, `ExchangeCalendar`, `StockTokenAllowList`, `MarketFactory`, frozen interfaces, generated ABIs | ✅ built and reviewed |
| **M2** | `LMSRMarket` trading: math, rounding, fees and ramp, halt, gasless entry (EIP-3009, Permit2) | ✅ built and merged |
| **M3** | `SettlementOracle`: settlement, voids, claims (its price source was replaced in M8s) | ✅ built and merged |
| **M4** | Keeper | ✅ built and merged |
| **M5a** | Indexer, public API and monitor | ✅ built and merged |
| **M5b** | Wallet-connected site on the public API | ✅ built and merged |
| **M6** | MCP server for agents: 22 tools over stdio and Streamable HTTP, with a recovery mode | ✅ built and merged |
| **M7** | `HousePool`, `FeeRouter`, `$CLSR` token and staking | ✅ built and merged |
| **M8s** | Settlement source: Chainlink only (the price at the bell), no UP/DOWN markets | ✅ built and merged |
| **M8** | Launch on Base: a small pool started by the team and open to others up to a cap, six stocks, small budgets. The contracts have not had an external review yet | ✅ deployed on 2026-12-27 |

Open design decisions are tracked in the
[M1 design spec](docs/superpowers/specs/2026-11-21-closari-monorepo-m1-design.md) under "Open decisions before M2/M7".

## Honest boundaries

- **Settlement is not the exchange's closing print.** It is the Chainlink price at the bell, usually within 0.5% of that
  print, in token terms. On 570 stock days on Base, from August to December 2026, it was more than 0.5% off on 7 of them
  and 1.37% at most ([the measurements](docs/measurements)). On the 474 of these days that had a
  winner, the print never lay on the other side of the strike; that does not rule out a day on which it does.
- **Closari depends on one feed per token.** There is no second source: if the feed stops or answers out of range,
  the day voids. The feed's operator can change its aggregator or its update threshold.
- **The owner multisig chooses what future markets settle on.** After the timelock's delay it can give a stock another
  price feed, and every day listed after that settles on the new one. A day that is listed already keeps its feed. The
  guardian can cancel the change while it waits, and belongs to the same team.
- **The 48 hours are a promise, not a limit in the code.** The owner multisig can propose another delay, a shorter one or
  none. That proposal waits for the delay in force, and anybody can see it on the chain.
- **The house pool can lose**, up to the full budget of every market on a given day. Whoever holds pool
  shares carries that loss: the team, and everybody who deposited.
- **Circle, the issuer of USDC, can freeze wallets, pause the token and replace its contract code.** A frozen wallet waits; nobody else is affected.
  If it froze a Closari market, no new day could be listed until it ends the freeze.
- **Closari's services are conveniences, not gatekeepers.** If they stop, the exits are still open on the contracts: see [Keep access to your funds](docs/keep-access-to-your-funds.md).
- **Access is restricted.** The front end, API, MCP server and relayer block the United States, Canada, the United
  Kingdom, the EU/EEA and other restricted or sanctioned jurisdictions from opening positions. They go by the country
  of the IP address ([IP Geolocation by DB-IP](https://db-ip.com)), and refuse an address whose country is unknown. A VPN
  or a wrong entry in that data gets around it. Contracts cannot be geofenced, and legal risk is real.
- Closari is built on Chainlink's public price feeds. It is not affiliated with Base, Coinbase, Chainlink or Circle,
  and none of them has reviewed or approved it.

---

## For developers

| Path | What |
|---|---|
| `apps/site` | The website (React/Vite): paper trading by default, live mode with network config |
| `contracts` | Foundry project (`@closari/contracts`) |
| `packages/core` | Generated ABIs, calendar and strike references (`@closari/core`) |
| `apps/{keeper,indexer,api,mcp,calendar}` | Services: `keeper` from M4; `indexer` and `api` from M5a; `mcp` from M6; `calendar` later |
| `packages/{service,db}` | Shared service code (logging, alerts, discovery, the log pager) and the Postgres schema and migrations (M5a) |
| `infra` | OVH VPS stack (Caddy, Postgres, indexer, API) and shared-host run files; see `infra/README.md` |
| `docs/superpowers/specs` | Design spec, interface change log, cross-milestone obligations, open decisions |

Setup: Bun 1.4.2 (`.bun-version`), Foundry 1.8.1 (`.foundry-version`), Node 24.

    bun install --frozen-lockfile
    git submodule update --init --recursive
    bun run site:build && bun run site:preview      # http://127.0.0.1:4173/
    bun run contracts:test

Checks (as CI runs them; it also scans the history for secrets with gitleaks):

    bun run lint && bun run typecheck
    bun run test:ts                                 # every unit test; the database tests skip without TEST_DATABASE_URL
    bun run checks                                  # dependency pins, I11 multiplier rule, banned words, copy, test list
    bun run --cwd packages/db drift                 # the schema and its migrations agree
    bun run contracts:build && bun run abi:check
    bun run contracts:test                          # and in contracts: fmt:check, test:ffi, snapshot:check, coverage
    bun run static                                  # Slither and Wake against the triage file
    bun run keeper:e2e                              # the daily cycle on anvil
    bun run services:test && bun run services:e2e   # indexer and API; TEST_DATABASE_URL names a TimescaleDB server
    bun run mcp:e2e                                 # the MCP server on the same stack, and its recovery mode on anvil
    bun run site:build:live && node apps/site/verification/bundle-check.mjs --live
    bun run site:build && bun run site:check
    bun run site:e2e                                # Playwright on anvil

Fork tests run against Base (8453) and need `RPC_8453`. Without `FORK_BLOCK_8453` they run on a block of a few seconds ago; an
older one needs an archive RPC. A suite that skips is a failure, except the tests that `scripts/checks/run-fork.ts` names.

    RPC_8453=<rpc> [FORK_BLOCK_8453=<block>] bun run contracts:test:fork

Local deploy (anvil only; mocks are never deployed to 8453). The script refuses unless `CLOSARI_LOCAL_DEPLOY=true`
and the RPC is an anvil node (31337, or an anvil fork of 8453):

    anvil --port 8545                                              # or: anvil --fork-url "$RPC_8453" --port 8546
    cd contracts && CLOSARI_LOCAL_DEPLOY=true forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80

Frozen interfaces (`contracts/src/interfaces`, hashes in `contracts/interfaces.lock.json`): never edit an interface
without first appending an entry to the "Interface change log" in
`docs/superpowers/specs/2026-11-21-closari-monorepo-m1-design.md` (what changed, why, which milestones it affects).
Then rebuild and re-freeze:

    bun run contracts:build && bun run abi:write && bun run abi:freeze && bun run abi:check

A security fault is reported in private: [SECURITY.md](SECURITY.md). Versions: [CHANGELOG.md](CHANGELOG.md).

Media masters (films, campaign, art sources) and internal working documents are kept outside this public repository.

**Licence:** the contracts' code (`contracts/`) is under the Business Source License 1.1, see [LICENSE](LICENSE): anybody may use it to work with the contracts that Closari has deployed, and from 2030-12-27 at the latest it is under MIT. A file that names another licence is under that one. For the rest of this repository (services, site, tools) no licence is decided yet.
