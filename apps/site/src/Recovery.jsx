import { VOID_PAYS } from "./voids";
import React from "react";
import { Bracket } from "./shared";
import { BASE } from "@closari/core/chain";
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
        who: "Anyone. The USDC goes to `account`, never to the caller.",
        when: "Once the market has resolved or voided; while it trades the call reverts. A resolved market pays 1 USDC per winning share. " + VOID_PAYS + " An account already paid, or owed nothing, gets nothing. If USDC refuses the transfer, the claim is deferred: the account stays unclaimed and can claim again later.",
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
        want: "Sell shares before trading ends",
        contract: "Market",
        fn: "sell(outcome, sh, minNet, deadline, builder)",
        file: "LMSRMarket.sol",
        who: "The share owner. It sells the caller’s own shares and pays the caller.",
        when: "While the market trades, before `haltTs` (when that day’s US session opens, 9:30 ET) and no later than `deadline`. It reverts while the stock token’s multiplier differs from the one fixed at listing, while a multiplier change is set to take effect between the listing and an hour after the close, and while the token’s oracle is paused. `sh` is the number of shares to sell, in base units. It reverts if the amount after the fee is below `minNet`, or if the sale would push a price past the contract’s bounds (split a very large sale). `builder` can be the zero address.",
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
        when: "Whenever the pool’s free cash, less the estimated value of all queued requests, covers the amount. The shares are valued at `navInstant()` and the exit fee is kept back (`limits()` reports it; the contract caps it at 1.00%). It reverts below `minAssets`, or if USDC refuses the payout; nothing is deferred.",
      },
      {
        // HousePool.requestWithdraw
        want: "Queue a withdrawal",
        contract: "House pool",
        fn: "requestWithdraw(shares, receiver)",
        file: "HousePool.sol",
        who: "The pool-share owner.",
        when: "Any time, for shares worth at least `MIN_REQUEST()` at `navInstant()` (10 USDC); a smaller request reverts, and `withdrawInstant` takes any amount. The shares move into the pool and the request cannot be cancelled. It is paid by `processQueue`, oldest first, with no exit fee.",
      },
      {
        // HousePool.processQueue, _matured
        want: "Pay out matured queued withdrawals",
        contract: "House pool",
        fn: "processQueue(maxItems)",
        file: "HousePool.sol",
        who: "Anyone. Each payout goes to the receiver named in its request.",
        when: "Only while no market that has traded is still live (`tradedLiveMarkets()` is 0). It pays up to `maxItems` matured requests, oldest first. A request has matured if it was made before the current window opened (`windowOpenedAt`, reset when the last traded market is swept) or at least 24 hours ago. It stops at the first request that free cash cannot cover. A payout that USDC refuses stays owed to the receiver.",
      },
      {
        // HousePool.claimWithdrawal
        want: "Collect a queued payout that was deferred",
        contract: "House pool",
        fn: "claimWithdrawal(receiver)",
        file: "HousePool.sol",
        who: "Anyone. The USDC goes to `receiver`.",
        when: "While `owedWithdrawal(receiver)` is above zero. If USDC refuses the transfer again, the amount stays owed.",
      },
      {
        // ClsrStaking.unstake
        want: "Unstake $CLSR",
        contract: "Staking",
        fn: "unstake(amount)",
        file: "ClsrStaking.sol",
        who: "The staker. It pays the caller.",
        when: "Once staking is open: before that, `staking()` on the factory gives an address without a contract. Any time, with no lock, except while the CLSR token itself refuses transfers (a pause or a blocklist). Stake still in its 7-day warm-up is taken first, then mature stake.",
      },
    ],
  },
  {
    group: "Settlement steps and void fallbacks",
    rows: [
      {
        // SettlementOracle.settleClose, _closeRound, _guards
        want: "Settle the day's close",
        contract: "Settlement oracle",
        fn: "settleClose(token, dayId, roundId)",
        file: "SettlementOracle.sol",
        who: "Anyone. No fee and no price data: the call names a Chainlink round and the oracle checks it against the feed. The caller is credited a close bounty as far as the bounty fund allows, and collects it with `claimBounty`.",
        when: "More than 5 minutes (300 s) after the session close (`closeTs`), until 2 hours (7,200 s) after it, while the day is not final. The day is final at once. `roundId` must be the last round of the token's Chainlink proxy (`clFeed` in the factory's `dayInfo(token, dayId)`) written at or before `closeTs`; any other id reverts. To find it, read `latestRoundData()` on the proxy and step back with `getRoundData(roundId)` until `updatedAt` is at or before `closeTs`. Round ids are `phase << 64 | n`; if round 1 of the current phase was written after `closeTs`, look in the phase before it. The price is the Chainlink price at the bell, usually within 0.5% of the exchange’s closing price.",
      },
      {
        // SettlementOracle.voidExpired
        want: "Void a day nobody settled",
        contract: "Settlement oracle",
        fn: "voidExpired(token, dayId)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "When the day is not final and more than 2 hours (7,200 s) have passed since the session close. The day becomes final as a void, and `settleMarkets` then voids its markets.",
      },
      {
        // SettlementOracle.settleMarkets, _settle, _tie
        want: "Resolve or void the day’s markets",
        contract: "Settlement oracle",
        fn: "settleMarkets(token, dayId, from, to)",
        file: "SettlementOracle.sol",
        who: "Anyone.",
        when: "Once the day’s close is final. It settles the markets at index `from` up to, not including, `to`, and skips markets that are already final. A market voids when the day is void, or when a strike or interval edge lies within the day's tie band (0.5% at launch) of the settlement price. Otherwise it resolves.",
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
        who: "Anyone. The USDC goes to `builder`.",
        when: "For markets already distributed, once per builder and market. If the transfer is refused, those markets stay unclaimed.",
      },
      {
        // FeeRouter.claimBounty
        want: "Pay a settler its bounty",
        contract: "Fee router",
        fn: "claimBounty(settler)",
        file: "FeeRouter.sol",
        who: "Anyone. The USDC goes to `settler`.",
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
  [
    "The USDC token",
    "`USDG()` on the house pool. The contracts were first written for another coin, and this function kept its name; it gives the address of USDC",
  ],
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
          This build has no network configured, so it does not show the
          addresses. The contracts are on {BASE.name} (chain id {BASE.id}), and
          the README of the Closari repository lists them.
        </p>
        <p>
          You need one address to start from: the market factory. Every other
          contract can be read from it, as listed below.
        </p>
        <Lookups />
      </section>
    );
  const network =
    live.chainId === BASE.id
      ? `${BASE.name} (chain id ${BASE.id})`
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
/** The first block of the deploy (contracts/deployments/8453.json): no log of ours is older. */
export const DEPLOY_BLOCK = 75941278;
/** Of seven public nodes that were tried, the one that gives event logs, which the recovery mode needs. */
const LOG_NODE = "https://base-rpc.publicnode.com";
const onBase = live?.chainId === BASE.id;
const mcpEntry = `{
  "command": "bun",
  "args": ["run", "<repo>/apps/mcp/src/stdio.ts", "--recovery"],
  "env": {
    "CLOSARI_RPC_URL": "${LOG_NODE}",
    "CLOSARI_FACTORY": "${onBase ? live.factory : "<factory address>"}",
    "CLOSARI_START_BLOCK": "${DEPLOY_BLOCK}"
  }
}`;
function IfClosariStops() {
  return (
    <main className="inner docs-detail recovery-page">
      <Bracket href="/recovery">Keep access to your funds</Bracket>
      <h1>{RECOVERY_TITLES["/if-closari-stops"]}</h1>
      <p className="lead">
        Positions, claims and pool shares are held by the contracts on
        Base, not by Closari’s servers. The website, the API and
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
            Amounts are in base units: USDC and pool shares have 6 decimals,
            so 1 USDC is 1000000. A market’s <code>state()</code> is 0 while it
            trades, 1 once resolved and 2 once voided; <code>finalInfo()</code>{" "}
            gives the winning outcome or the void prices. On chain, outcome 1
            of an above-strike market is Yes, and range intervals are numbered
            from 0, the lowest interval at 0.
          </p>
          <p>
            In the oracle calls, <code>token</code> is the address that a market’s
            own <code>config()</code> gives. On Base that is Closari’s reader
            contract for the stock and not the token that Coinbase issues, whose
            address the reader’s <code>token()</code> gives. The reader holds
            nothing, and there is nothing in it to buy. <code>dayId</code> is the trading date’s day number, counted in
            UTC days from 1970-01-01: 2026-11-23 is day 20780. The same <code>config()</code> gives it.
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
            mode. It reads the contracts through a node of Base and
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
            <code>CLOSARI_RPC_URL</code> has to be a node that gives event logs,
            and most public ones do not: <code>{BASE.publicRpcUrl}</code> refuses.
            The one above worked on 2026-12-28. If it stops, take a node with a
            key of your own. <code>CLOSARI_FACTORY</code> is the factory address,
            and <code>CLOSARI_START_BLOCK</code> the block of the deploy: nothing
            of Closari is older. <code>--recovery</code> is the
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
