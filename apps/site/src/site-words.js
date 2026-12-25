// Sentences that are not the same in the paper build, on the test network and on Robinhood Chain: what is listed, and what
// kind of money it is. `SITE` says which build this is; a test renders the pages of each.
import { dailyMarkets, launch, launchAssets, paperTemplate, universe } from "./markets.js";

const names = launch.tickers.slice(0, -1).join(", ") + " and " + launch.tickers.at(-1);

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
        lead: `One market a stock on each trading day, for ${names}: does the token close above its price at the listing? Each market has ${launch.budget} USDG from the pool, so it is for small trades. Trading ends at 9:30 ET.`,
      };

const LISTED = `The launch lists ${names}, with one market for each on a trading day: does the token close above its price at the listing? There are no range markets.`;
const PAPER_DESK_HAS =
  "covers ten companies and two funds. Search NVDA, TSLA, AAPL, AMD, META, MSFT, AMZN, GOOGL, PLTR or MU for a company. SPY and QQQ open the ETF markets. Each instrument has six strikes and one range ladder here.";
const PAPER_ACCOUNT =
  "A fresh account starts with 10,000 paper USDG, and prices come from a fixed sample session. You can review an order, see a fill and track what you hold in this browser.";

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
            ? "Yes. The terminal trades real USDG on Robinhood Chain from your own wallet, and you can lose everything that you pay for a position."
            : "No. This is a test network: the terminal trades test money without any value.") +
          " There is also a paper terminal, with paper money and a fixed sample session; its pages are marked as paper.",
        positions:
          "In the live terminal your positions are on the chain, under your wallet’s address: connect the same wallet and open the portfolio. The paper terminal saves its fills in this browser only.",
        stocks: `${LISTED} The paper terminal is larger, with sample prices: it has twelve stocks and funds.`,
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
  ({ paper: "Sample session", testnet: "Test network", mainnet: "Robinhood Chain" })[site];

export const termsLabel = (site) => (site === "paper" ? "Preview terms" : "Terms & risks");

/** At the foot of the phone's menu. */
export const session = (site) => (site === "paper" ? "Paper session" : "Trading in USDG");
