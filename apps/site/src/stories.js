import {
  CHANGES,
  CLOSING,
  CONTRACT_REVIEW,
  DAILY_USE,
  DAY_LIMIT,
  ENTRY_COST,
  FREEZE_RULE,
  GUARDIAN_TEAM,
  GUARDIAN_VOID,
  LAUNCH_CAP,
  LOSE_ALL,
  MINIMUMS,
  POOL_FUNDING,
  QUEUE_RULE,
  SIMULATION,
  SMALL_HOLDING,
} from "./pool-words.js";
import { KEEPER_PAYS, TIE_PAST, TIE_RULE, VOID_PAYS } from "./voids.js";

import { PAPER_DESK } from "./live/env.ts";
export const chapters = [
  {
    slug: "technology",
    name: "Technology",
    tag: "Pricing",
    deck: "The screen says 51¢. What will two shares cost?",
    alt: "An oscilloscope displays two stepped signals above a coiled coral cable.",
    heading: "The price of the next share",
    intro:
      "A launch market on NVDA opens near 51¢ for the next Yes share. Start buying and the quote moves. The market is small, so it moves quickly. The slider above traces what happens to that price as a single order grows.",
    notes: [
      [
        "Inventory",
        "How a trade moves the curve",
        "Closari uses a logarithmic market scoring rule, or LMSR, to turn the number of shares sold in each outcome into a price. Buying Yes makes the next Yes share more expensive. In a two-outcome market, No falls by the same amount. The two prices add up to 1 USDG.",
      ],
      [
        "Market depth",
        "Why the budget matters",
        "Before trading opens, the house pool assigns a budget to the market. A larger budget makes the curve flatter. The same purchase then moves the quote less. At launch the budget is 3 USDG, so 1 USDG of Yes moves the price from 51¢ to about 61¢. The budget also sets the most the pool can lose on that market.",
      ],
      [
        "On the ticket",
        "Read the average before you confirm",
        "The ticket adds up the cost of each share along the curve. It shows the average you would pay, the fee and the price the next trader would see. Change the quantity to compare all three.",
      ],
    ],
    link: ["Try the NVDA quote", "/terminal/nvda"],
  },
  {
    slug: "how-it-works",
    name: "What we do",
    tag: "Market formats",
    deck: "One question a stock: above the price at listing, or not?",
    alt: "A mechanical selector slides between three translucent outcome tabs.",
    heading: "One question about the close",
    intro:
      "The launch lists one market a stock each trading day. It asks whether the token closes above its price at listing, rounded to 0.50. The paper desk uses another template: seven markets a stock with 140 USDG each. The launch has one market a stock with 3 USDG.",
    notes: [
      [
        "NVDA",
        "Above a strike",
        "The token stood at $187.19 when the day was listed, so the market asks: will NVDA finish above $187.00? Choose Yes or No. The strike is per token, and the desk shows its equivalent per share alongside it. " +
          TIE_RULE +
          " " +
          TIE_PAST,
      ],
      [
        "TSLA",
        "Inside a range, on the paper desk",
        "The launch has no range markets. On the paper desk, with a $400 reference, the middle of TSLA’s three intervals runs from $394 up to, but excluding, $406. A $399.40 close, more than 0.5% from both edges, puts that interval in the money. Each winning share pays 1 USDG.",
      ],
      [
        "SPY",
        "Close to a strike",
        "SPY’s close is read from its Chainlink feed at the bell, accurate to ±0.5%. When a strike or range edge lies within 0.5% of that price, the market voids and every share is paid at its opening price.",
      ],
    ],
    link: ["Browse the 12 instruments", "/markets"],
  },
  {
    slug: "case-study",
    name: "Case study",
    tag: "NVDA trade",
    deck: "Follow 2 NVDA Yes shares from a 51¢ quote to the closing bell.",
    alt: "An open case file holds a price chart and a silicon die.",
    heading: "A 1.13 USDG ticket",
    intro:
      "Take the launch market asking whether NVDA will close above $187.00. It opens at about 51¢. A 2-share buy costs 1.13 USDG before fees, not 1.02: the market holds only 3 USDG, so the price rises along the way. The 0.25% launch fee adds 0.0028 USDG. That puts the entry cost at 1.13 USDG and the next Yes quote at about 62.3¢.",
    notes: [
      [
        "2.00 USDG",
        "A clear close above $187",
        "Each Yes share pays 1 USDG when the close is above the strike by more than 0.5%. Receiving 2.00 USDG against the 1.13 USDG entry leaves a gain of 0.87 USDG.",
      ],
      [
        "0.00 USDG",
        "A clear close below $187",
        "The No shares pay 1 USDG each. This ticket holds only Yes shares, so it pays zero. The buyer loses the 1.13 USDG paid at entry.",
      ],
      [
        "Variable",
        "A close too near the strike",
        "If the settlement price is within 0.5% of $187, the market voids. Each share is paid at its opening price, about 51¢, so the ticket gives back 1.02 USDG and the 0.0028 USDG fee. That is 0.12 USDG less than the shares cost, because this order moved the price.",
      ],
    ],
    link: ["Open the NVDA desk", "/terminal/nvda"],
  },
  {
    slug: "settlement",
    name: "Settlement",
    tag: "Oracle rules",
    deck: "Which price counts when the exchange rings the bell?",
    alt: "A domed exchange bell with a coral plunger.",
    heading: "From the end of trading to a result",
    intro:
      "A news ticker may show a different close. Closari reads the stock token’s Chainlink feed at the bell, in token terms. The timetable below follows a regular US trading day, in Eastern time.",
    notes: [
      [
        "09:30 ET",
        "Trading ends",
        "Buying and selling end when the US market opens, on early-close days too. Positions stay open until the result, and the market keeps the USDG needed to pay them. In the last 30 minutes, from 9:00 ET, an extra fee rises to 2.50%.",
      ],
      [
        "16:00 ET",
        "Read the price at the bell",
        "The price is the last Chainlink round for the stock token written at or before the bell: the Chainlink price at the bell, accurate to ±0.5%. It is not the exchange’s closing print. The early-close bell is 13:00 ET.",
      ],
      [
        "16:05 ET",
        "Settlement opens",
        "Anyone can settle the day once more than five minutes have passed since the bell. The wait gives every round written by the bell time to show on the feed. The same step decides whether the price is usable. A corporate action, an oracle pause, a zero answer, a round more than about a day old, or an answer more than twice or less than half the day’s reference price voids that stock’s markets for the day. A strike or range edge within 0.5% of the price voids that market. On an early-close day settlement opens at 13:05 ET.",
      ],
      [
        "18:00 ET",
        "The settle window closes",
        "Two hours after the bell, a stock nobody has settled voids for the day. Even with a valid price, a strike or a bucket edge within 0.5% of it voids that particular market. The full rules cover corporate actions and unscheduled closures.",
      ],
    ],
    link: ["Read all settlement rules", "/docs/settlement"],
  },
  {
    slug: "liquidity",
    name: "Liquidity",
    tag: "House pool",
    deck: "Where does the USDG for a winning share come from?",
    alt: "A calibrated reservoir shows the liquid level above its outlet valve.",
    heading: "A budget before the first trade",
    intro:
      POOL_FUNDING +
      " When a market is listed, the pool gives it its own USDG. The launch is small on purpose: the team starts the pool with 100 USDG, and a market gets 3 USDG for each market, for small trades only. Those 3 USDG are what the market maker quotes with, and the most the pool can lose on that market. The money stays with the market through settlement.",
    notes: [
      [
        "A winning share",
        "Paid by the market itself",
        "A market holds its budget and everything traders paid for their shares. That covers every winning share, so a payout does not wait for the pool.",
      ],
      [
        "A losing day",
        "What the pool can lose",
        "Several markets can lose on the same day. The most a day can cost the pool is that day’s budgets added up, and no more.",
      ],
      [
        "Before a deposit",
        "You can lose it",
        `${LOSE_ALL} ${SIMULATION}`,
      ],
    ],
    closing:
      "The pool receives 80% of the trading fees and carries the market maker’s losses.",
    link: ["Read the pool example", "/journal/pool"],
  },
  {
    slug: "faq",
    name: "FAQ",
    tag: "Desk guide",
    deck: "Reading a quote, finding a fill, and knowing what happens at the bell.",
    alt: "A mint reference box holds a set of tabbed cards.",
    heading: "Questions at the desk",
    intro:
      "Start with the task in front of you, or search a term from your ticket. The examples use the same paper account and sample session you see in the terminal.",
    notes: [],
    link: ["Open the paper terminal", PAPER_DESK],
  },
  {
    slug: "roadmap",
    name: "Roadmap",
    tag: "Engineering plan",
    deck: "What has to work before Closari can settle a live trading day?",
    alt: "A folded contour map traces a coral route between stops.",
    heading: "What counts as ready",
    intro:
      "Getting from a paper quote to a live payout takes eight engineering milestones. The code of the first seven is written and tested. The eighth is the launch. Select a milestone for the work it covers and the test it has to pass.",
    notes: [],
    link: ["Inspect the settlement rules", "/docs/settlement"],
  },
].map((chapter, index) => ({
  ...chapter,
  index,
  art: "/chapters/" + chapter.slug + ".webp",
  bannerIcon: "/chapter-icons/" + chapter.slug + ".webp",
  href: "/field/" + chapter.slug,
}));

export const faq = [
  [
    "Can I trade with real funds here?",
    "This is a paper terminal. A fresh account starts with 10,000 paper USDG, and prices come from a fixed sample session. You can review an order, see a fill and track what you hold in this browser.",
    "Using the terminal",
  ],
  [
    "Why does my order cost more than the displayed price?",
    "The displayed price applies to the next share. As you buy, subsequent shares cost a little more. The ticket shows the average for your full order, then adds the fee. Reduce the quantity to see the difference.",
    "Using the terminal",
  ],
  [
    "Where did my positions go?",
    "The terminal saves fills and favorites in this browser for this particular site address. Return to the same address and browser profile to reopen your account. A different port or browser profile starts a separate paper account.",
    "Using the terminal",
  ],
  [
    "Which stocks and funds can I explore?",
    "The desk covers ten companies and two funds. Search NVDA, TSLA, AAPL, AMD, META, MSFT, AMZN, GOOGL, PLTR or MU for a company. SPY and QQQ open the ETF markets. Each instrument has six strikes and one range ladder here. The launch starts with NVDA, TSLA and PLTR and one market for each.",
    "Using the terminal",
  ],
  [
    "When can I trade?",
    "From shortly after the previous close until 9:30 ET, when the US market opens: evenings, nights and weekends included. In the last 30 minutes an extra fee rises to 2.50%. After 9:30 nobody can buy or sell in that day’s markets. The next day’s markets open after the result.",
    "Trading and settlement",
  ],
  [
    "Can I sell before the result?",
    "Yes, until trading ends at 9:30 ET: you sell your shares back to the market maker. After that they stay as they are until the result, about 16:05 ET, or 13:05 ET on an early-close day. The paper desk lets you try a sale against shares you already hold.",
    "Trading and settlement",
  ],
  [
    "How do I get my payout?",
    "Once a market has its result, each winning share can be claimed for 1 USDG on the portfolio page. " +
      KEEPER_PAYS,
    "Trading and settlement",
  ],
  [
    "What do I receive on a void?",
    VOID_PAYS +
      " The amount you receive can differ from what you paid. " +
      GUARDIAN_TEAM +
      ", and Closari publishes every guardian void with its reason.",
    "Trading and settlement",
  ],
  [
    "What if the close is almost exactly at the strike?",
    TIE_RULE + " " + TIE_PAST,
    "Trading and settlement",
  ],
  [
    "What if the closing price lands on a range edge?",
    "If the settlement price is within 0.5% of an edge, the whole three-bucket market voids and pays the opening prices. Otherwise, one interval wins. Each interval includes its lower bound and excludes its upper bound.",
    "Trading and settlement",
  ],
  [
    "Can I put money into the pool?",
    `${POOL_FUNDING} ${LOSE_ALL} ${SIMULATION} ${DAILY_USE} ${DAY_LIMIT} ${CHANGES} ${GUARDIAN_VOID} ${CONTRACT_REVIEW} ${LAUNCH_CAP}`,
    "The pool",
  ],
  [
    "How do I take money out of the pool?",
    `At once, for a fee of 0.25%, as far as the pool’s free cash covers it, or through the queue. ${QUEUE_RULE} ${MINIMUMS} ${SMALL_HOLDING}`,
    "The pool",
  ],
  [
    "When can I not deposit?",
    `${FREEZE_RULE} ${CLOSING} When the pool has reached its cap there is no room either. ${ENTRY_COST} The page shows that cost. Above 1% it asks you again, and above 3% it refuses the deposit.`,
    "The pool",
  ],
  [
    "Do I need $CLSR to place a trade?",
    "The proposed protocol lets you trade with USDG without holding $CLSR. Staking $CLSR would unlock access features and discounts on the base fee. The extra fee in the last 30 minutes still applies.",
    "Access and fees",
  ],
];

export const roadmap = [
  [
    "M1",
    "Calendar & listings",
    "Set the trading day, its bell time and the instruments eligible for listing. Each market needs the right token multiplier and price feed before it can open.",
    "Run the listing service against holidays, early closes and split dates. Check that it skips ineligible listings and assigns the right bell time to each trading day.",
  ],
  [
    "M2",
    "Market maker",
    "Implement the inventory curve, fees, rounding and the end of trading. A quote needs to survive the move from a screen to a signed order.",
    "Compare fills with a high-precision reference and check that the pool’s worst possible loss stays within its budget.",
  ],
  [
    "M3",
    "Settlement",
    "Bind the feed to the market and implement close-round selection, guards, voids and claims. One close round must resolve against the right trading day.",
    "Replay Chainlink rounds at the bell and on either side of it. Verify which markets resolve, which void and how much each holder can claim.",
  ],
  [
    "M4",
    "Keeper",
    "The keeper finds the Chainlink round for the bell and submits its id. A standby finishes the job if the primary goes offline.",
    "Stop the primary keeper during a simulated twelve-token session. Its standby must finish settlement.",
  ],
  [
    "M5",
    "Indexer & API",
    "Turn contract events into account positions, quotes and settlement records that another application can read.",
    "Replay a chain reorganization and compare API quotes with the contracts. A saved settlement proof must also verify offline.",
  ],
  [
    "M6",
    "Agent tools",
    "Give external tools a way to find a market, request a quote and prepare an order. The user’s signing key stays local.",
    "Run discovery, local signing, submission and a claim on a fork, then reconcile the resulting position.",
  ],
  [
    "M7",
    "Pool & access",
    "Connect the pool, market budgets, withdrawals and fee routing. Add the staking tiers and base-fee discounts.",
    "Test withdrawals while markets hold reserves. Check the fee split and verify when a newly staked balance becomes eligible.",
  ],
  [
    "M8",
    "Launch",
    "Put the contracts on Robinhood Chain and start small: a pool that the team starts with 100 USDG, a few stocks and small budgets. The contracts have not had an external review yet.",
    "Run a whole trading day on a copy of the chain, from the listing to the payouts, before the real one.",
  ],
];
export const articles = [
  [
    "strike",
    "Two shares at 51¢",
    "Pricing",
    "How order size changes the price you actually pay.",
    "case-study",
    "A quote machine and order slip on a trading desk.",
  ],
  [
    "range",
    "Three ways a stock can close",
    "Markets",
    "Inside the three buckets of a TSLA range market on the paper desk.",
    "how-it-works",
    "A row of compartments represents possible closing ranges.",
  ],
  [
    "bell",
    "What counts as the bell?",
    "Session",
    "The last Chainlink round written at or before 16:00 ET, accurate to ±0.5%.",
    "settlement",
    "A clock and a bell mark the time of the close.",
  ],
  [
    "oracle",
    "Two rounds at the bell",
    "Settlement",
    "How the contract tells which Chainlink round was the last one before the bell.",
    "settlement",
    "Two receivers sit side by side.",
  ],
  [
    "pool",
    "The budget behind a quote",
    "Liquidity",
    "How reserved USDG sets the limit for each market.",
    "liquidity",
    "A tank shows the level of the market reserve.",
  ],
  [
    "access",
    "What $CLSR unlocks",
    "Access",
    "The proposed access tiers and fee discounts.",
    "technology",
    "A physical pass slides into an access reader.",
  ],
].map(([slug, title, topic, deck, chapter, alt]) => ({
  alt,
  slug,
  title,
  topic,
  deck,
  chapter,
  art: "/journal/" + slug + ".webp",
}));
