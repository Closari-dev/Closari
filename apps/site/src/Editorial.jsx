import { InstrumentIcon } from "./InstrumentIcon";
import React, { useEffect, useState } from "react";
import {
  formats,
  price,
  contract,
  defaultLevel,
  launch,
  percent,
  baseFeeBps,
} from "./markets";
import { chapters, articles } from "./stories";
import Chapter, { Questions, LocalTimes } from "./Chapters";
import { Icon, Bracket } from "./shared";
import { GUARDIAN_VOIDS } from "./links";
import { SITE } from "./live/env.ts";
import { marketIndex, stage } from "./site-words";
import { CONTRACT_REVIEW, DAILY_USE, LOSE_ALL, POOL_FUNDING, SIMULATION } from "./pool-words";
import { TIE_PAST, TIE_RULE, VOID_PAYS } from "./voids";
import RecoveryPage from "./Recovery";
import "./editorial.css";
const marketURL = (a, f) =>
  "/terminal/" +
  a.ticker.toLowerCase() +
  (formats.includes(f) ? "?format=" + encodeURIComponent(f) : "");
function Markets({ route }) {
  const index = marketIndex(SITE);
  const initial = new URL(route, location.origin).searchParams.get("format");
  const [format, setFormat] = useState(
      formats.includes(initial) ? initial : "All",
    ),
    [view, setView] = useState("Grid"),
    [search, setSearch] = useState("");
  useEffect(
    () => setFormat(formats.includes(initial) ? initial : "All"),
    [initial],
  );
  const list = index.assets.filter((a) =>
    [a.ticker, a.name, a.issuer, a.sector]
      .join(" ")
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  return (
    <main className="inner markets-page">
      <h1>
        Markets<sup>({String(index.assets.length).padStart(2, "0")})</sup>
      </h1>
      <p className="lead">
        {index.lead} Closari
        uses an oracle price at the bell, which can differ from the exchange’s
        closing print.
      </p>
      <div className="market-controls">
        {index.hasFormats && (
          <div className="filter-group" aria-label="Market format">
            {["All", ...formats].map((f) => (
              <button
                aria-label={f}
                aria-pressed={format === f}
                onClick={() => setFormat(f)}
                key={f}
              >
                {f}
              </button>
            ))}
          </div>
        )}
        <div className="market-tools">
          <label className="market-search">
            <Icon name="search" size={14} />
            <input
              type="search"
              aria-label="Find a stock token"
              placeholder="Find ticker"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <div className="filter-group" aria-label="Index layout">
            {["Grid", "List"].map((v) => (
              <button
                aria-label={v}
                aria-pressed={view === v}
                key={v}
                onClick={() => setView(v)}
              >
                {v}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className={"market-index " + view.toLowerCase()}>
        {list.map((a, i) => (
          <a className="market-card" key={a.ticker} href={marketURL(a, format)}>
            <div className="market-cap">
              <span>
                {String((index.hasFormats ? a.index : i) + 1).padStart(2, "0")}{" "}
                <b>{a.issuer}</b>
              </span>
              <span>{a.ticker}</span>
            </div>
            <div className="market-photo">
              <img
                className="issuer-sculpture"
                src={a.sculpture}
                alt={a.issuer + " logo"}
                width={720}
                height={720}
                loading={a.index < 3 ? "eager" : "lazy"}
              />
              <span className="image-open">
                <Icon name="diagonal" />
              </span>
            </div>
            <div className="market-detail-line">
              <span>{format === "All" ? a.sector : format + " market"}</span>
              <span className="directory-strike">
                {!index.hasFormats
                  ? "Above the price at the listing"
                  : format === "Range"
                    ? "Three intervals"
                    : price(contract(a, "Strike", defaultLevel).strike) +
                      " token"}
                {index.hasFormats && format !== "Range" && (
                  <small>
                    ≈ {price(contract(a, "Strike", defaultLevel).equivalent)} /
                    share
                  </small>
                )}
              </span>
            </div>
          </a>
        ))}
      </div>
      {!list.length && (
        <p className="no-results">
          No token matches “{search}”.{" "}
          <button onClick={() => setSearch("")}>Clear search</button>
        </p>
      )}
    </main>
  );
}
function Journal() {
  return (
    <main className="inner journal">
      <h1>
        Journal<sup>(06)</sup>
      </h1>
      <p className="lead">
        A closer read of the prices, rules and capital behind a daily close.
      </p>
      <div className="journal-grid">
        {articles.map((a) => (
          <a href={"/journal/" + a.slug} key={a.slug}>
            <div className="journal-cover">
              <img src={a.art} alt={a.alt} />
            </div>
            <p className="eyebrow">{a.topic} &nbsp; / &nbsp; Field note</p>
            <h2>{a.title}</h2>
            <p>{a.deck}</p>
          </a>
        ))}
      </div>
    </main>
  );
}
const notes = {
  strike: [
    [
      "Two Yes shares",
      "A launch market on NVIDIA opens Yes at about 0.51 USDG, and that is only the starting point. Its budget is 3 USDG, so every order moves it. A 2-share buy costs about 1.13 USDG before fees, 57¢ a share on average.",
    ],
    [
      "Follow the fill",
      "At the 0.25% launch fee, the total still rounds to 1.13 USDG. The market then quotes Yes at about 62.3¢. Just before trading ends the extra fee would add up to 0.03 USDG. The paper terminal uses the same pricing curve with larger markets, so the same order moves it less.",
    ],
  ],
  range: [
    [
      "The three intervals",
      "The launch has no range markets; the paper desk shows them with 140 USDG each. With a $400 TSLA reference, the example edges are $394 and $406 per token, 1.5% either side. Each bucket includes its lower edge. The upper edge belongs to the next bucket.",
    ],
    [
      "Inside the middle bucket",
      "They start at about 35¢, 31¢ and 34¢. Fifty shares of the $394–$406 bucket cost about 17.70 USDG before fees. A $399.40 settlement, more than 0.5% from both edges, pays 50 USDG. A settlement within 0.5% of an edge voids the ladder.",
    ],
  ],
  bell: [
    [
      "The price at the bell",
      "Closari's settlement price is the last Chainlink round for the stock token written at or before 16:00 ET: the Chainlink price at the bell, accurate to ±0.5%. It is already in token terms. It is not the exchange's closing print.",
    ],
    [
      "Why there is a void band",
      "The feed writes a new round when the price moves 0.5%, or once a day. Between rounds the market can move up to that much, so a market whose strike or edge is within 0.5% of the settlement price voids instead of being decided.",
    ],
  ],
  oracle: [
    [
      "The round before the bell",
      "Anyone can settle a day by naming a Chainlink round. The contract accepts only the last round written at or before the bell, in the feed's current phase or the one before it, and reverts on any other.",
    ],
    [
      "The round after it",
      "The proof is the round after it: written after the bell, or not written yet. Both rounds stay readable on the feed, so anyone can check the choice later.",
    ],
  ],
  pool: [
    [
      "A bounded allocation",
      "The launch starts with a pool of 100 USDG from the team. A market gets 3 USDG of it, and that is the most it can cost the pool. Its depth is the budget divided by ln(1 ÷ the lowest opening price). The NVDA example opens at about 51¢ and 49¢, which gives a liquidity parameter of about 4.2 shares. That is enough for small trades only.",
    ],
    [
      "After the close",
      "After settlement each market sends back what its winning shares do not need. The pool can lose its full budget on several markets in one session.",
    ],
    [
      "Whose money it is",
      `${POOL_FUNDING} ${LOSE_ALL} ${SIMULATION} ${DAILY_USE} ${CONTRACT_REVIEW}`,
    ],
  ],
  access: [
    [
      "What the token is for",
      "The proposed $CLSR tiers provide higher API rate limits and access to limited later market types. Trading and exiting positions require no $CLSR.",
    ],
    [
      "How a discount applies",
      "Proposed tiers reduce the base fee by 10%, 20% or 30% after a seven-day staking warm-up. The extra fee in the last 30 minutes still applies in full. Token supply and tier sizes remain open decisions. Holders receive no trading-fee allocation.",
    ],
  ],
};
function Article({ article }) {
  const next = articles[(articles.indexOf(article) + 1) % articles.length],
    related = chapters.find((s) => s.slug === article.chapter);
  return (
    <main className="inner article">
      <p className="eyebrow">{article.topic} / Journal</p>
      <h1>{article.title}</h1>
      <p className="lead">{article.deck}</p>
      <figure className="article-plate">
        <img className="article-cover" src={article.art} alt={article.alt} />
      </figure>
      <div className="chapter-body">
        <aside>
          <Bracket href="/journal">All notes</Bracket>
        </aside>
        <article>
          {notes[article.slug].map(([h, p]) => (
            <section className="body-section" key={h}>
              <h2>{h}</h2>
              <p>{p}</p>
            </section>
          ))}
          <Bracket href={related.href}>Field study / {related.name}</Bracket>
        </article>
      </div>
      <a href={"/journal/" + next.slug} className="next-study">
        <span className="eyebrow">Next note</span>
        <strong>{next.title}</strong>
        <Icon name="arrow" />
      </a>
    </main>
  );
}
function Protocol() {
  return (
    <main className="inner protocol">
      <p className="eyebrow">Closari / Protocol</p>
      <h1>
        A market for
        <br />
        the closing bell.
      </h1>
      <div className="protocol-leads">
        <p>
          Closari is designed for daily markets on tokenized stocks. Each one
          gives a closing price a question to answer.
        </p>
        <div>
          <p>
            Each market asks whether a token closes above its price at listing.
            The launch is small: one market a stock, 3 USDG each, for small
            trades only. The market maker quotes shares in USDG until the US
            market opens at 9:30 ET. The result comes after the close.
          </p>
          <p>
            The guardian of the markets belongs to the Closari team, which has
            its own money in the pool. It can void a market before its trading ends: every share is
            then paid at its average price since the listing, and the fees come
            back.
          </p>
        </div>
      </div>
      <figure className="hall-panorama">
        <img
          src="/edition/settlement-hall.webp"
          alt="Illustrated Closari exchange hall with a TSLA closing-range example."
        />
      </figure>
      <div className="chapter-index">
        {chapters.map((s) => (
          <a href={s.href} key={s.slug}>
            <img src={s.art} alt="" />
            <span className="eyebrow">0{s.index + 1}</span>
            <h2>{s.name}</h2>
            <p>{s.deck}</p>
            <Icon name="diagonal" />
          </a>
        ))}
      </div>
    </main>
  );
}
const documents = {
  settlement: {
    title: "Settlement rules",
    intro:
      "From the end of trading to a resolved or void market.",
    sections: [
      [
        "When trading ends",
        "Trading in a day's markets ends at 9:30 ET, when the US market opens on that day, early-close days included. Nobody can buy or sell after that. Shares stay as they are until the result.",
      ],
      [
        "The price at the bell",
        "The settlement price is the last Chainlink round for the stock token written at or before 16:00 ET (13:00 on early-close days): the Chainlink price at the bell, accurate to ±0.5%. It is not the exchange's closing print. Settlement opens five minutes after the bell, at 16:05 ET (13:05 on early-close days). The wait gives every round written by the bell time to show on the feed.",
      ],
      [
        "One source",
        "The asset's Chainlink feed is the only source. There is no second feed to compare against: fixed guards catch an unusable round instead.",
      ],
      [
        "Guards and corporate actions",
        "A specified multiplier change, an oracle pause, a zero or negative answer, a round more than about a day older than the bell, or an answer more than twice or less than half the day's reference price voids the stock's daily markets. That reference is the feed's latest round when the day was listed. A strike or interval edge within 0.5% of the settlement price voids that market.",
      ],
      ["Too close to the strike", TIE_RULE + " " + TIE_PAST],
      [
        "No observation or unscheduled closure",
        "A day nobody settles within two hours of the bell voids. The guardian can void a market before its trading ends. That is meant for an unscheduled exchange closure, but the contract does not check the reason.",
      ],
      [
        "Whose the guardian is",
        <>
          The guardian belongs to the Closari team, which has its own money in
          the pool. Closari
          publishes every guardian void with its reason in{" "}
          <a
            className="inline-link"
            href={GUARDIAN_VOIDS}
            target="_blank"
            rel="noopener noreferrer"
          >
            the list of guardian voids
          </a>
          .
        </>,
      ],
      [
        "What the team can change",
        "No role can move funds or stop a claim. The owner multisig can choose the price feed for days that are not listed yet, and so what they settle on, and it can shorten the delay before a change; each of these changes has to wait out the delay in force.",
      ],
      [
        "Void payment",
        VOID_PAYS,
      ],
    ],
  },
  fees: {
    title: "Fees & share prices",
    intro:
      "The paper terminal uses the base fee, at a moment before the extra fee starts.",
    sections: [
      [
        "Market price and fill price",
        "Shares are quoted in USDG. The marginal price changes along the market-maker curve as shares are bought or sold. The trade review shows the average price and total fee.",
      ],
      [
        "The rates",
        `The base fee is ${percent(baseFeeBps)} of trade value on buys and sells during the launch period. The plan is ${percent(launch.fullFeeBps)} from ${launch.fullFeeDay} on, for the markets listed after the change. In the last 30 minutes of trading, from 9:00 to 9:30 ET, an extra fee rises in a straight line to 2.50%.`,
      ],
      [
        "After resolution",
        "The split is 80% to the house pool, 10% to the treasury, 5% to settlement bounties and 5% to builders. Without a builder, its portion goes to the pool. A void refunds fees paid in that market.",
      ],
    ],
  },
  access: {
    title: "Access & integrations",
    intro:
      "Where Closari can be used, and what a program can do with it.",
    sections: [
      [
        "Where it can be used",
        "The website, the API, the MCP server and the relayer take no new positions from the United States, Canada, the United Kingdom, the EU/EEA and other restricted places. Selling and claiming stay open everywhere.",
      ],
      [
        "API and agent tools",
        "The public API gives markets, quotes, positions and settlement proofs. The MCP server lets an agent prepare an order, sign it with its own wallet and send it.",
      ],
      [
        "Dependencies",
        "Every market depends on its stock token, that token’s Chainlink feed and the contracts. The contracts have not had an external review yet. The paper terminal reads no live prices.",
      ],
    ],
  },
  privacy: {
    title: "Preview privacy",
    intro: "Paper trades and watchlist choices are saved by this browser.",
    sections: [
      [
        "What is stored",
        "The terminal records the side, quantity, ticker, market format and outcome for each paper fill. Watchlist storage contains the chosen ticker symbols.",
      ],
      [
        "Where it stays",
        "The preview saves these entries in local storage for this site’s origin. It collects no wallet signatures or account details. Clearing site data in your browser removes the local paper history.",
      ],
      [
        "Photographs and files",
        "The adapted site serves its fonts, editorial artwork and stock marks from the same origin. The archived Gobo comparison uses original external resources.",
      ],
    ],
  },
  terms: {
    title: "Preview terms",
    intro:
      "What the paper terminal is, and what to know about Closari itself.",
    sections: [
      [
        "Paper session",
        "All balances, fills, charts and positions in the paper terminal are illustrative. Paper USDG has no monetary value. The paper terminal sends no transaction to a chain.",
      ],
      [
        "Status",
        "Closari is new. The contracts have not had an external review yet. The fees, sizes and strikes of new markets can change.",
      ],
      [
        "Names and marks",
        "Company and fund names identify the underlying assets. The editorial photographs are original visual studies. No affiliation or endorsement by the issuers, chain, or oracle providers is represented.",
      ],
    ],
  },
};
function Docs({ slug }) {
  const d = documents[slug];
  if (d)
    return (
      <main className="inner docs-detail">
        <Bracket href="/docs">Field guide</Bracket>
        <h1>{d.title}</h1>
        <p className="lead">{d.intro}</p>
        {slug === "settlement" && <LocalTimes />}
        <div className="doc-sections">
          {d.sections.map(([h, p]) => (
            <section className="body-section" key={h}>
              <h2>{h}</h2>
              <p>{p}</p>
            </section>
          ))}
        </div>
      </main>
    );
  return (
    <main className="inner docs-index">
      <p className="eyebrow">Documentation / {stage(SITE)}</p>
      <h1>The field guide.</h1>
      <p className="lead">
        Read the rule behind a quote, a fee or a closing price.
      </p>
      <div className="doc-links">
        {Object.entries(documents).map(([key, d]) => (
          <a key={key} href={"/docs/" + key}>
            <InstrumentIcon name={key} />
            <h2>{d.title}</h2>
            <p>{d.intro}</p>
            <Icon name="diagonal" />
          </a>
        ))}
      </div>
      <h2 className="faq-head">Frequently asked questions</h2>
      <Questions />
    </main>
  );
}
export default function Editorial({ route }) {
  const path = new URL(route, location.origin).pathname,
    [, section, slug] = path.split("/");
  if (section === "markets") return <Markets route={route} />;
  if (section === "field") {
    const story = chapters.find((s) => s.slug === slug);
    if (story) return <Chapter key={slug} story={story} />;
  }
  if (section === "journal") {
    const article = articles.find((a) => a.slug === slug);
    if (article) return <Article article={article} />;
    if (!slug) return <Journal />;
  }
  if (section === "protocol" && location.hash === "#roadmap")
    return (
      <Chapter
        key="roadmap"
        story={chapters.find((s) => s.slug === "roadmap")}
      />
    );
  if (section === "protocol") return <Protocol />;
  if (section === "docs" && (!slug || documents[slug]))
    return <Docs slug={slug} />;
  if ((section === "recovery" || section === "if-closari-stops") && !slug)
    return <RecoveryPage slug={section} />;
  return (
    <main className="inner">
      <h1>Page unavailable.</h1>
      <p className="lead">
        Return to the field studies or open the market index.
      </p>
      <Bracket href="/">Back to Closari</Bracket>
    </main>
  );
}
