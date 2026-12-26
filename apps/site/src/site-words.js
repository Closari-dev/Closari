// Sentences that are not the same in the paper build, on the test network and on Base, the mainnet: what is listed, and what
// kind of money it is. `SITE` says which build this is; a test renders the pages of each.
import { BASE } from "@closari/core/chain";
import { dailyMarkets, joined, launch, launchAssets, paperTemplate, universe } from "./markets.js";

const names = joined(launch.tickers);

/** The same words as core's settlement.TOKEN_PRICE, for the pages that do not load core. */
export const TOKEN_PRICE =
  "A price here is the price of the stock token, not exactly of the share: Chainlink's feed gives the share's price times the token's multiplier. The multiplier grows on the day a dividend is paid, and a split changes it.";
/** Core's settlement.COINBASE_TRUST, CHAIN_CLOCK and CLOSE_DISTANCE. */
export const COINBASE_TRUST =
  "Whoever controls Coinbase's keys for a stock token could change its share ratio, or pause its price, shortly before the close and undo it again. The day could then settle on a wrong price. The contracts refuse only a price that is more than double or less than half the day's reference price. Closari's monitor raises an alert, but nobody can undo a settled day.";
export const CHAIN_CLOCK =
  "If Base stops for a while, its clock can lie behind real time afterwards, and trades could then be made with knowledge of later prices. Closari pauses its own quotes while the clock is late, and the guardian can void the open markets before trading ends. This follows from a rule that Base documents; it is partly unproven.";
export const CLOSE_DISTANCE =
  "The result follows the feed's last round at or before 16:00 ET (13:00 on early-close days). On 570 stock days on Base, from August to December 2026, it lay within 0.42% of the exchange's closing price on 95% of them and 1.37% away at most, on a day when the price moved fast into the bell. On the 474 of these days that had a winner, the exchange's closing price never lay on the other side of the strike. On 16 of the 92 ties it did, and those markets were void. That does not rule out a wrong winner: a distance just over 0.5% is enough for one, 7 of the 570 days were over 0.5% and 1 over 1%, the sample is small, and a sudden move at the bell counts. Nothing in the contracts would catch an error of the feed at the close that is smaller than a factor of two.";
/** Core's settlement.LEFT_OUT_DAYS. */
export const LEFT_OUT_DAYS =
  "Closari's keeper lists no market of a stock for the day on which its dividend is paid, for the day of a split and for the trading day before a split, and the guardian blocks such a day. If somebody else lists it before the block, the day voids when the change or the pause is there at its settlement.";

/** Whose tokens the markets follow, and what Closari has to do with them. */
export const stockTokens = (site) =>
  (site === "mainnet"
    ? `The markets follow the prices of tokenized stocks that Coinbase issues on ${BASE.name}: ${joined(launch.symbols)}. Coinbase offers them only outside the United States, to people in the places that it allows. It can change a token's multiplier and pause its price at any time; if such a change or pause is there when a day is settled, its markets void. `
    : "The markets follow the prices of tokenized stocks. ") +
  "Closari reads their price and their multiplier and nothing else: it does not sell, hold or hand out stock tokens. For each stock it has a small reader contract that passes these values on; that contract is not a token, and there is nothing in it to buy. A share of a market is not a share of a company.";

/** On the front page, where a link leads to the chain's documentation. Only the mainnet's build runs on it. */
export const chainSign = (site) => (site === "mainnet" ? "On " : "Planned for ") + BASE.name;

/** The market index: the paper list, or what the launch lists. */
export const marketIndex = (site) =>
  site === "paper"
    ? {
        assets: universe,
        hasFormats: true,
        lead: `${dailyMarkets} daily markets on ${universe.length} stock tokens. ${paperTemplate}`,
      }
    : {
        assets: launchAssets,
        hasFormats: false,
        lead: `One market a stock on each trading day, for ${names}: does the token close above its price at the listing? Each market has ${launch.budget} USDC from the pool, so it is for small trades. Trading ends at 9:30 ET.`,
      };

const LISTED = `The launch lists ${names}, with one market for each on a trading day: does the token close above its price at the listing? There are no range markets.`;
const PAPER_DESK_HAS =
  "covers ten companies and two funds. Search NVDA, TSLA, AAPL, AMD, META, MSFT, AMZN, GOOGL, PLTR or MU for a company. SPY and QQQ open the ETF markets. Each instrument has six strikes and one range ladder here.";
const PAPER_ACCOUNT =
  "A fresh account starts with 10,000 paper USDC, and prices come from a fixed sample session. You can review an order, see a fill and track what you hold in this browser.";

/** The FAQ's answers about the desk in front of the reader. */
export const deskAnswers = (site) =>
  site === "paper"
    ? {
        funds: `This is a paper terminal. ${PAPER_ACCOUNT}`,
        positions:
          "The terminal saves fills and favorites in this browser for this particular site address. Return to the same address and browser profile to reopen your account. A different port or browser profile starts a separate paper account.",
        stocks: `The desk ${PAPER_DESK_HAS} The launch starts with ${names} and one market for each.`,
      }
    : {
        funds:
          (site === "mainnet"
            ? "Yes. The terminal trades real USDC on Base from your own wallet, and you can lose everything that you pay for a position."
            : "No. This is a test network: the terminal trades test money without any value.") +
          " There is also a paper terminal, with paper money and a fixed sample session; its pages are marked as paper.",
        positions:
          "In the live terminal your positions are on the chain, under your wallet’s address: connect the same wallet and open the portfolio. The paper terminal saves its fills in this browser only.",
        stocks: `${LISTED} ${stockTokens(site)} The paper terminal is larger, with sample prices: it has twelve stocks and funds.`,
      };

export const faqIntro = (site) =>
  site === "paper"
    ? "Start with the task in front of you, or search a term from your ticket. The examples use the same paper account and sample session you see in the terminal."
    : "Start with the task in front of you, or search a term from your ticket.";

export const browse = (site) =>
  site === "paper" ? `Browse the ${universe.length} instruments` : "Browse the launch markets";

/** In the footer of every public page, and above the documentation. */
export const stage = (site) => (site === "paper" ? "Design preview" : "Stock-close markets");
export const network = (site) =>
  ({ paper: "Sample session", testnet: "Test network", mainnet: BASE.name })[site];

export const termsLabel = (site) => (site === "paper" ? "Preview terms" : "Terms & risks");

/** At the foot of the phone's menu. */
export const session = (site) => (site === "paper" ? "Paper session" : "Trading in USDC");
