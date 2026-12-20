import React from "react";
import { Bracket } from "./shared";
import { siteConfig } from "./live/env.ts";
// Live builds only, read the same way as main.jsx: in a paper build the env read folds to undefined,
// so this page names no address and the paper entry chunk stays free of the live config parser.
const live =
  import.meta.env.VITE_CLOSARI_API_URL && siteConfig.mode === "live"
    ? siteConfig
    : null;
export const RECOVERY_TITLES = {
  "/recovery": "Keep access to your funds",
  "/if-closari-stops": "What happens if the Closari service stops",
};
// Text with `code` spans: the backtick-delimited parts render as <code>, the rest as plain text.
function Rich({ text }) {
  return text
    .split("`")
    .map((part, i) =>
      i % 2 ? <code key={i}>{part}</code> : <React.Fragment key={i}>{part}</React.Fragment>,
    );
}
// Every row is checked against the contract source named in `file` (the line ranges are listed in
// the task report). Who may call it and when come from the function body and its modifiers only.
const exits = [
  {
    group: "Your positions",
    rows: [
      {
        // LMSRMarket.claim -> MarketSettlement.claimBatch / claimFor
        want: "Collect a payout on a resolved or voided market",
        contract: "Market",
        fn: "claim(account)",
        file: "LMSRMarket.sol",
        who: "Anyone. The USDG goes to `account`, never to the caller.",
        when: "Once the market has resolved or voided; while it trades the call reverts. A resolved market pays 1 USDG per winning share. A voided market pays each outcome’s shares at its void price, plus the fees that account paid on that market. An account already paid, or owed nothing, gets nothing. If USDG refuses the transfer, the claim is deferred: the account stays unclaimed and can claim again later.",
      },
      {
        // LMSRMarket.claimMany -> MarketSettlement.claimBatch
        want: "Collect payouts for several accounts at once",
        contract: "Market",
        fn: "claimMany(accounts)",
        file: "LMSRMarket.sol",
        who: "Anyone. Each account is paid its own payout.",
        when: "The same conditions as `claim`, for several accounts of one market in one call. An account whose transfer is refused is left unclaimed and does not stop the others.",
      },
      {
        // LMSRMarket.sell -> _trade -> _guard, _caVoidVisible
        want: "Sell shares before the halt",
        contract: "Market",
        fn: "sell(outcome, sh, minNet, deadline, builder)",
        file: "LMSRMarket.sol",
        who: "The share owner. It sells the caller’s own shares and pays the caller.",
        when: "While the market trades, before its halt (`haltTs`, 10 minutes before the session close) and no later than `deadline`. It reverts while the stock token’s multiplier differs from the one fixed at listing, while a multiplier change is set to take effect between the listing and an hour after the close, while the token’s oracle is paused, and on an up/down market from the open time until the open price is recorded. `sh` is the number of shares to sell, in base units. It reverts if the amount after the fee is below `minNet`, or if the sale would push a price past the contract’s bounds (split a very large sale). `builder` can be the zero address.",
      },
    ],
  },
  {
    group: "House pool and staking",
    rows: [
      {
        // HousePool.withdrawInstant
        want: "Leave the pool at once",
        contract: "House pool",
        fn: "withdrawInstant(shares, receiver, minAssets)",
        file: "HousePool.sol",
        who: "The pool-share owner. It burns the caller’s shares and pays `receiver`.",
        when: "Whenever the pool’s free cash, less the estimated value of all queued requests, covers the amount. The shares are valued at `navInstant()` and the exit fee is kept back (`limits()` reports it; the contract caps it at 1.00%). It reverts below `minAssets`, or if USDG refuses the payout; nothing is deferred.",
      },
      {
        // HousePool.requestWithdraw
        want: "Queue a withdrawal",
        contract: "House pool",
        fn: "requestWithdraw(shares, receiver)",
        file: "HousePool.sol",
        who: "The pool-share owner.",
        when: "Any time. The shares move into the pool and the request cannot be cancelled. It is paid by `processQueue`, oldest first, with no exit fee.",
      },
      {
        // HousePool.processQueue, _matured
        want: "Pay out matured queued withdrawals",
        contract: "House pool",
        fn: "processQueue(maxItems)",
        file: "HousePool.sol",
        who: "Anyone. Each payout goes to the receiver named in its request.",
        when: "Only while no market that has traded is still live (`tradedLiveMarkets()` is 0). It pays up to `maxItems` matured requests, oldest first. A request has matured if it was made before the current window opened (`windowOpenedAt`, reset when the last traded market is swept) or at least 24 hours ago. It stops at the first request that free cash cannot cover. A payout that USDG refuses stays owed to the receiver.",
      },
      {
        // HousePool.claimWithdrawal
        want: "Collect a queued payout that was deferred",
        contract: "House pool",
        fn: "claimWithdrawal(receiver)",
        file: "HousePool.sol",
        who: "Anyone. The USDG goes to `receiver`.",
        when: "While `owedWithdrawal(receiver)` is above zero. If USDG refuses the transfer again, the amount stays owed.",
      },
      {
        // ClsrStaking.unstake
        want: "Unstake $CLSR",
        contract: "Staking",
        fn: "unstake(amount)",
        file: "ClsrStaking.sol",
        who: "The staker. It pays the caller.",
        when: "Any time, with no lock. Stake still in its 7-day warm-up is taken first, then mature stake.",
      },
    ],
  },
  {
    group: "Settlement steps and void fallbacks",
    rows: [
      {
        // SettlementOracle.submitClose, _checkSubmit, _width, _price
        want: "Submit the closing price",
        contract: "Settlement oracle",
        fn: "submitClose(token, dayId, tier, pythUpdate, clRoundId)",
        file: "SettlementOracle.sol",
        who: "Anyone with a signed Pyth price update. The call pays Pyth’s update fee in ETH; any excess is refunded.",
        when: "From the session close (`closeTs`) until 2 hours (7,200 s) after it, for the first price. A higher tier can replace it within 30 minutes (1,800 s) of the first submission. `tier` is a number: C is 1, B is 2 and A is 3 (0 means none), and a higher tier is a higher number. The update must be published in the close second (tier A), the 5 seconds before it (tier B) or the 60 seconds before it (tier C). A tier A price is final at once. `clRoundId` names the last Chainlink round at or before the close (0 when the feed’s current phase has none).",
      },
      {
        // SettlementOracle.finalizeClose
        want: "Finalize a lower-tier closing price",
        contract: "Settlement oracle",
        fn: "finalizeClose(token, dayId)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "At least 30 minutes (1,800 s) after the first close price for that day was submitted, while the day is not final.",
      },
      {
        // SettlementOracle.voidExpired
        want: "Void a day that has no closing price",
        contract: "Settlement oracle",
        fn: "voidExpired(token, dayId)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "When no close price was submitted and more than 2 hours (7,200 s) have passed since the session close. The day becomes final as a void, and `settleMarkets` then voids its markets.",
      },
      {
        // SettlementOracle.recordOpen, _checkSubmit, _width, _price
        want: "Record the opening price of an up/down market",
        contract: "Settlement oracle",
        fn: "recordOpen(token, dayId, tier, pythUpdate)",
        file: "SettlementOracle.sol",
        who: "Anyone with a signed Pyth price update. The call pays Pyth’s update fee in ETH; any excess is refunded.",
        when: "Days with an up/down market only. From the session open (`openTs`) until 2 hours (7,200 s) after it, for the first price; a higher tier within 30 minutes (1,800 s) of the first. `tier` is a number: C is 1, B is 2 and A is 3 (0 means none), and a higher tier is a higher number. The update must be published in the open second (tier A), or within 5 seconds (tier B) or 60 seconds (tier C) after it. A tier A price is final at once. An update with a bad price or too wide a confidence band reverts (`BadOpen`): the open stays unset and a higher tier can still land.",
      },
      {
        // SettlementOracle.finalizeOpen
        want: "Finalize a lower-tier opening price",
        contract: "Settlement oracle",
        fn: "finalizeOpen(token, dayId)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "Days with an up/down market: at least 30 minutes (1,800 s) after the first open price was submitted, while the open is not final.",
      },
      {
        // SettlementOracle.voidNoOpen
        want: "Void an up/down market that has no opening price",
        contract: "Settlement oracle",
        fn: "voidNoOpen(token, dayId)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "Days with an up/down market: when no open price was submitted and more than 2 hours (7,200 s) have passed since the session open. It voids the up/down market if it still trades.",
      },
      {
        // SettlementOracle.settleMarkets, _settle, _syncOpen
        want: "Resolve or void the day’s markets",
        contract: "Settlement oracle",
        fn: "settleMarkets(token, dayId, from, to)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "Once the day’s close is final. It settles the markets at index `from` up to, not including, `to`, and skips markets that are already final. A market voids when the day is void, when a strike or interval edge is inside the price’s confidence band, or, for up/down, when there is no usable open or the close and the open are within their combined confidence bands. Otherwise it resolves.",
      },
    ],
  },
  {
    group: "After settlement",
    rows: [
      {
        // FeeRouter.distribute -> LMSRMarket.pullFees -> MarketSettlement.pullFeesTo
        want: "Move a resolved market’s fees out of the market",
        contract: "Fee router",
        fn: "distribute(market)",
        file: "FeeRouter.sol",
        who: "Anyone.",
        when: "For a resolved market listed by the factory; it reverts on a market that has not resolved. It pulls the market’s fees once and splits them between the pool, the treasury, settlement bounties and builders. A second call does nothing. A voided market keeps its fees for the refunds paid by `claim`.",
      },
      {
        // LMSRMarket.sweep -> MarketSettlement.sweepFinal -> HousePool.onSweep
        want: "Send a final market’s unneeded cash to the pool",
        contract: "Market",
        fn: "sweep()",
        file: "LMSRMarket.sol",
        who: "Anyone.",
        when: "Once per market, after it has resolved or voided. On a resolved market that still holds fees, it reverts until `distribute(market)` has run. It keeps back what claims need, so claims do not wait for it. The pool counts a traded market as live until it is swept, which is what `processQueue` waits for.",
      },
      {
        // FeeRouter.claimBuilder
        want: "Pay a builder its fee rebate",
        contract: "Fee router",
        fn: "claimBuilder(builder, markets)",
        file: "FeeRouter.sol",
        who: "Anyone. The USDG goes to `builder`.",
        when: "For markets already distributed, once per builder and market. If the transfer is refused, those markets stay unclaimed.",
      },
      {
        // FeeRouter.claimBounty
        want: "Pay a settler its bounty",
        contract: "Fee router",
        fn: "claimBounty(settler)",
        file: "FeeRouter.sol",
        who: "Anyone. The USDG goes to `settler`.",
        when: "While the router owes that address a bounty. The oracle and the factory credit bounties for settlement and listing calls, as far as the bounty fund allows. A refused transfer stays owed.",
      },
    ],
  },
];
const lookups = [
  ["The house pool", "`pool()` on the factory"],
  ["The staking contract", "`staking()` on the factory"],
  ["The settlement oracle", "`oracle()` on the factory"],
  ["The fee router", "`router()` on the factory"],
  [
    "The markets of one stock token on one day",
    "`marketsOf(token, dayId)` on the factory. A market’s own `config()` gives its `token` and `dayId`",
  ],
  [
    "Every market listed",
    "The factory’s `DayListed` logs. `isMarket(address)` confirms that the factory made a market",
  ],
  ["The USDG token", "`USDG()` on the house pool"],
];
const columns = [
  "What you want",
  "Contract",
  "Function",
  "Who may call it",
  "When",
];
function ExitTable({ group, rows }) {
  return (
    <div className="exit-table">
      <table>
        <caption>{group}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th scope="col" key={c}>
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.fn}>
              <th scope="row" data-label={columns[0]}>
                {r.want}
              </th>
              <td data-label={columns[1]}>{r.contract}</td>
              <td data-label={columns[2]}>
                <code>{r.fn}</code>
                <small>contracts/src/{r.file}</small>
              </td>
              <td data-label={columns[3]}>
                <Rich text={r.who} />
              </td>
              <td data-label={columns[4]}>
                <Rich text={r.when} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function Addresses() {
  if (!live)
    return (
      <section className="body-section">
        <h2>Contract addresses</h2>
        <p>
          The protocol is not deployed yet, so there are no contract addresses
          to show. This preview build has no network configured.
        </p>
        <p>
          A deployment needs one address to start from: the market factory.
          Every other contract can be read from it, as listed below.
        </p>
        <Lookups />
      </section>
    );
  const network =
    live.chainId === 4663
      ? "Robinhood Chain (chain id 4663)"
      : "Local devnet (chain id 31337, test tokens only)";
  return (
    <section className="body-section">
      <h2>Contract addresses</h2>
      <p>
        This build is configured for {network}. Start from the market factory:
      </p>
      <p className="recovery-address">
        <code>{live.factory}</code>
        {live.explorerUrl && (
          <a
            href={`${live.explorerUrl}/address/${live.factory}`}
            rel="noopener noreferrer"
            target="_blank"
          >
            Open in the block explorer
          </a>
        )}
      </p>
      <p>Every other contract can be read from the factory:</p>
      <Lookups />
    </section>
  );
}
function Lookups() {
  return (
    <dl className="recovery-lookups">
      {lookups.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>
            <Rich text={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
const mcpEntry = `{
  "command": "bun",
  "args": ["run", "<repo>/apps/mcp/src/stdio.ts", "--recovery"],
  "env": {
    "CLOSARI_RPC_URL": "<any Robinhood Chain RPC>",
    "CLOSARI_FACTORY": "<factory address>",
    "CLOSARI_START_BLOCK": "<factory deploy block, optional>"
  }
}`;
function IfClosariStops() {
  return (
    <main className="inner docs-detail recovery-page">
      <Bracket href="/recovery">Keep access to your funds</Bracket>
      <h1>{RECOVERY_TITLES["/if-closari-stops"]}</h1>
      <p className="lead">
        Positions, claims and pool shares are held by the contracts on
        Robinhood Chain, not by Closari’s servers. The website, the API and
        the settlement keeper make these contracts easier to use. Each exit
        below is a contract function you can call yourself.
      </p>
      <div className="doc-sections">
        <section className="body-section">
          <h2>Calling a contract without Closari</h2>
          <p>
            Every call below can be made from any wallet, through a block
            explorer’s “write contract” page for that contract or any tool
            that can send a contract call. None of them needs the Closari
            website or API.
          </p>
          <p>
            Amounts are in base units: USDG and pool shares have 6 decimals,
            so 1 USDG is 1000000. A market’s <code>state()</code> is 0 while it
            trades, 1 once resolved and 2 once voided; <code>finalInfo()</code>{" "}
            gives the winning outcome or the void prices. On chain, outcome 1
            of an above-strike market is Yes, outcome 1 of an up/down market is
            Up, and range intervals are numbered from 0, lowest first.
          </p>
          <p>
            In the oracle calls, <code>token</code> is the stock token’s address
            and <code>dayId</code> is the trading date’s day number, counted in
            UTC days from 1970-01-01: 2026-11-23 is day 20780. A market’s own{" "}
            <code>config()</code> gives both.
          </p>
        </section>
      </div>
      <h2 className="recovery-head">The exits</h2>
      {exits.map((g) => (
        <ExitTable key={g.group} group={g.group} rows={g.rows} />
      ))}
      <div className="doc-sections">
        <Addresses />
        <section className="body-section">
          <h2>Without the Closari website or API</h2>
          <p>
            The first route needs only a wallet and a block explorer. Open the
            contract’s page, connect your wallet on its “write contract” tab,
            and call the function from the table with your own values. Read
            functions such as <code>claimable(account)</code> on a market or{" "}
            <code>owedWithdrawal(receiver)</code> on the pool show what is
            waiting first.
          </p>
          <p>
            The Closari repository also includes an MCP server with a recovery
            mode. It reads the contracts through any Robinhood Chain RPC and
            prepares unsigned transactions for claims, pool withdrawals (
            <code>withdrawInstant</code>, <code>requestWithdraw</code> and{" "}
            <code>claimWithdrawal</code>), sells and unstaking; your own wallet
            signs and sends them. It describes the settlement steps,{" "}
            <code>distribute</code>, <code>sweep</code> and{" "}
            <code>processQueue</code> but does not build them: call those
            through a block explorer or another tool. From the repository root,
            run{" "}
            <code>bun run mcp:recovery</code>. As an MCP client entry:
          </p>
          <pre className="recovery-code">
            <code>{mcpEntry}</code>
          </pre>
          <p>
            <code>CLOSARI_RPC_URL</code> is any Robinhood Chain RPC and{" "}
            <code>CLOSARI_FACTORY</code> the factory address.{" "}
            <code>CLOSARI_START_BLOCK</code> is optional: the factory’s deploy
            block, which makes the scan faster. <code>--recovery</code> is the
            same as <code>CLOSARI_MODE=recovery</code>. The default{" "}
            <code>auto</code> mode switches to the chain on its own when the
            API cannot be reached, provided <code>CLOSARI_RPC_URL</code> and{" "}
            <code>CLOSARI_FACTORY</code> are also set.
          </p>
          <p>
            The repository guide <code>docs/keep-access-to-your-funds.md</code>{" "}
            walks through the same steps.
          </p>
        </section>
      </div>
    </main>
  );
}
const advice = [
  [
    "Keep your recovery phrase offline and private",
    "Write it down and keep it where only you can reach it. A screenshot, a cloud note or an email copy can be read by anyone who gets into that account.",
  ],
  [
    "Never type it into a website",
    "The Closari site connects to your wallet and asks it to sign; it never asks for your recovery phrase. A page or message that asks for it is trying to take control of your wallet.",
  ],
  [
    "Consider a second wallet, or a hardware wallet for larger balances",
    "A hardware wallet keeps the keys on a separate device and shows each transaction there for you to confirm. A second wallet keeps everyday activity apart from larger balances.",
  ],
  [
    "Test a recovery while balances are small",
    "Restore the wallet from its recovery phrase in another app or on another device, and check that the same address appears, before larger amounts depend on it.",
  ],
];
function Recovery() {
  return (
    <main className="inner docs-detail recovery-page">
      <Bracket href="/docs">Field guide</Bracket>
      <h1>{RECOVERY_TITLES["/recovery"]}</h1>
      <p className="lead">
        Your wallet is yours. Closari never holds your keys and has no recovery
        power. If you lose your wallet’s keys, Closari cannot restore them.
      </p>
      <div className="doc-sections">
        <section className="body-section">
          <h2>Why nobody else can restore access</h2>
          <p>
            The contracts pay the address that holds a position. Whoever
            controls that address’s key controls what it holds. Closari has no
            account behind your wallet that could pay you out, reverse a
            transaction or move a position to a new address.
          </p>
        </section>
        {advice.map(([h, p]) => (
          <section className="body-section" key={h}>
            <h2>{h}</h2>
            <p>{p}</p>
          </section>
        ))}
        <section className="body-section">
          <h2>If the Closari service stops</h2>
          <p>
            Your positions are held by the contracts, so your wallet can reach
            them without the website.
          </p>
          <Bracket href="/if-closari-stops">
            What happens if the Closari service stops
          </Bracket>
        </section>
      </div>
    </main>
  );
}
export default function RecoveryPage({ slug }) {
  return slug === "if-closari-stops" ? <IfClosariStops /> : <Recovery />;
}
