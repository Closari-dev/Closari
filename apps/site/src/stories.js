import { PAPER_DESK } from "./live/env.ts";
export const chapters = [
  {
    slug: "technology",
    name: "Technology",
    tag: "Pricing",
    deck: "The screen says 62¢. What will a hundred shares cost?",
    alt: "An oscilloscope displays two stepped signals above a coiled coral cable.",
    heading: "The price of the next share",
    intro:
      "On the NVDA paper desk, 62¢ is the price of the next Yes share. Start buying and the quote moves. The slider above traces what happens to that price as a single order grows.",
    notes: [
      [
        "Inventory",
        "How a trade moves the curve",
        "Closari uses a logarithmic market scoring rule, or LMSR, to turn the number of shares sold in each outcome into a price. Buying Yes makes the next Yes share more expensive. In a two-outcome market, No falls by the same amount. The two prices add up to 1 USDG.",
      ],
      [
        "Market depth",
        "Why the budget matters",
        "Before trading opens, the house pool assigns a budget to the market. A larger budget makes the curve flatter. The same purchase then moves the quote less. The budget also sets the most the pool can lose on that market.",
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
    deck: "Trade a price level or a range.",
    alt: "A mechanical selector slides between three translucent outcome tabs.",
    heading: "Two ways to read the same close",
    intro:
      "The paper desk has seven markets per stock token each trading day. Six ask about individual strikes. The range market asks a different question about the same closing price.",
    notes: [
      [
        "NVDA",
        "Above a strike",
        "Will the NVDA token finish above $190.00? Choose Yes or No. The strike is per token, and the desk shows its equivalent per share alongside it. If the settlement price is within 0.5% of the strike, the market voids.",
      ],
      [
        "TSLA",
        "Inside a range",
        "With a $400 reference, the middle of TSLA’s three intervals runs from $394 up to, but excluding, $406. A $399.40 close, more than 0.5% from both edges, puts that interval in the money. Each winning share pays 1 USDG.",
      ],
      [
        "SPY",
        "Close to a strike",
        "SPY’s close is read from its Chainlink feed at the bell, accurate to ±0.5%. When a strike or range edge lies within 0.5% of that price, the market voids and every position is paid at its void prices.",
      ],
    ],
    link: ["Browse the 12 instruments", "/markets"],
  },
  {
    slug: "case-study",
    name: "Case study",
    tag: "NVDA trade",
    deck: "Follow 100 NVDA Yes shares from a 62¢ quote to the closing bell.",
    alt: "An open case file holds a price chart and a silicon die.",
    heading: "A 71.31 USDG ticket",
    intro:
      "Take the paper market asking whether NVDA will close above $190.00. Starting at 62¢, a 100-share buy costs 71.13 USDG before fees. A launch market is small, so the price rises along the way. The 0.25% launch fee adds 0.18 USDG. That puts the entry cost at 71.31 USDG and the next Yes quote at about 79.2¢.",
    notes: [
      [
        "100.00 USDG",
        "A clear close above $190",
        "Each Yes share pays 1 USDG when the close is above the strike by more than 0.5%. Receiving 100.00 USDG against the 71.31 USDG entry leaves a gain of 28.69 USDG.",
      ],
      [
        "0.00 USDG",
        "A clear close below $190",
        "The No shares pay 1 USDG each. This ticket holds only Yes shares, so it pays zero. The buyer loses the 71.31 USDG paid at entry.",
      ],
      [
        "Variable",
        "A close too near the strike",
        "If the settlement price is within 0.5% of $190, the market voids. The 100 shares redeem at the time-weighted Yes price over the final hour of trading, or the shorter trading life. The 0.18 USDG fee comes back as well.",
      ],
    ],
    link: ["Open this ticket", "/terminal/nvda"],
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
      "The Closari team funds the pool. It takes no deposits from anyone else. When a market is listed, the pool gives it its own USDG. A launch budget of 140 USDG gives the market maker room to quote and limits the pool’s loss on that market to 140 USDG. The money stays with the market through settlement.",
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
    "The desk covers ten companies and two funds. Search NVDA, TSLA, AAPL, AMD, META, MSFT, AMZN, GOOGL, PLTR or MU for a company. SPY and QQQ open the ETF markets. Each instrument has six strikes and one range ladder.",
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
    "What do I receive on a void?",
    "Each share redeems at its outcome’s time-weighted price over the last 60 minutes of trading, or the whole trading life if it was shorter. A guardian void uses the market’s entire trading life. Trading fees paid on that market are refunded. The amount you receive can differ from your original purchase. The guardian belongs to the same team that funds the pool, and Closari publishes every guardian void with its reason.",
    "Trading and settlement",
  ],
  [
    "What if the closing price lands on a range edge?",
    "If the settlement price is within 0.5% of an edge, the whole three-bucket market voids. Otherwise, one interval wins. Each interval includes its lower bound and excludes its upper bound.",
    "Trading and settlement",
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
    "Put the contracts on Robinhood Chain and start small: a pool funded by the team, a few stocks and small budgets. The contracts have not had an external review yet.",
    "Run a whole trading day on a copy of the chain, from the listing to the payouts, before the real one.",
  ],
];
export const articles = [
  [
    "strike",
    "A hundred shares at 62¢",
    "Pricing",
    "How order size changes the price you actually pay.",
    "case-study",
    "A quote machine and order slip on a trading desk.",
  ],
  [
    "range",
    "Three ways a stock can close",
    "Markets",
    "Inside the three buckets of a TSLA range market.",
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
