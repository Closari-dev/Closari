// The live site's pages on privacy and on what a visitor has to know. Every sentence says what the code or the setup does
// now; test/unit/privacy-terms.test.ts compares them with it. No promise, no claim about any law, no name and no address.
import {
  CHANGES,
  CLOSING,
  CONTRACT_REVIEW,
  GUARDIAN_VOID,
  LOSE_ALL,
  SIMULATION,
} from "./pool-words.js";
import {
  CHAIN_CLOCK,
  CLOSE_DISTANCE,
  COINBASE_TRUST,
  stockTokens,
  TOKEN_PRICE,
} from "./site-words.js";

/** Whom the API and the site refuse new positions and pool deposits (packages/core/src/geo/list.ts). */
export const BLOCKED_PLACES =
  "the United States and its territories, Canada, the United Kingdom with Gibraltar and the Crown Dependencies, the EU and the EEA with their outermost regions, Switzerland, the United Arab Emirates, Australia, Singapore, Thailand, Taiwan, Brazil, Argentina, South Korea and Ukraine, and from countries under sanctions: Cuba, Iran, North Korea, Syria, Russia, Belarus, Venezuela, Myanmar, Afghanistan, Iraq, Lebanon, Libya, Somalia, South Sudan, Sudan, Yemen, the Central African Republic, the Democratic Republic of the Congo and Mali";

/** `nodes`: the RPC servers of this build. */
export const privacy = (site, nodes) => ({
  title: "Privacy",
  intro:
    "What Closari keeps, what stays in your browser and what others can see. There is no account and no e-mail address to give. The site sets no cookies and loads no analytics.",
  sections: [
    [
      "On the chain, for good",
      "Every trade, deposit, withdrawal and claim is a public transaction. Your wallet’s address, the amounts and the times are on the chain for anybody to read, and nobody can delete them. Closari copies them into its own database, so that the site can show positions and results.",
    ],
    [
      "What the API keeps",
      "Besides that copy, the API’s database holds four things. An order that it prepares for you to sign: your wallet’s address, the market and the order. It is deleted about an hour after the order’s deadline. An order that the relayer sends for you: your wallet’s address, the market, the day, the transaction and its gas. These entries are not deleted. An API key that you create: its first eight characters, a fingerprint (SHA-256) of the whole key, the day you made it and the day of its last use. It is deleted after 90 days without use. The link between a key and your wallet: the wallet’s address and your signature. It is valid for 30 days and is deleted with the key.",
    ],
    [
      "Your IP address and your country",
      "The API uses your IP address to limit how many requests one connection can make. It holds the address in memory only; the database has no place for it. The web server works out your country from the address with a list of its own and asks nobody else. The country decides whether buying and pool deposits are open to you, and it is not stored in the database. The web server logs requests for the site’s pages, with your IP address, the time and the page, and keeps that log for about two weeks. Requests to the API are left out of it, because their address can contain your wallet’s address. Only when such a request fails there, the error log can hold both. The API’s own log can hold the address of a call that failed, without your IP address." +
        (site === "mainnet"
          ? ""
          : " The faucet of the test network keeps, for a day, fingerprints of the accounts and connections that got test money, and never the addresses themselves."),
    ],
    [
      "Backups",
      "The four things above are backed up every night, and the whole database every week. A backup is encrypted before it is written, and the server cannot open it again. The server keeps the newest 14 nightly and 8 weekly ones. The team copies them to a computer of its own, where nothing deletes them by itself. So what was deleted from the database can still be in a backup.",
    ],
    [
      "What stays in your browser",
      "The site remembers four things in this browser: which kind of wallet you connected, until you disconnect it; your price limit for orders; light or dark; and the fills and favorites of the paper terminal. Clear the site’s data in your browser to remove them. An API key is shown once and is not saved in the browser.",
    ],
    [
      "What others see",
      (site === "mainnet"
        ? `Your browser reads the chain directly, through a public RPC server that Closari does not run: ${nodes.map((u) => new URL(u).host).join(" or, when that one gives no answer, ")}. That server gets your IP address and sees what is read, including your wallet’s address.`
        : "On this test network your browser reads the chain through a server of Closari’s own, which gets your IP address and sees what is read, including your wallet’s address.") +
        " Your wallet sees this site and what you sign, and sends your own transactions through the server that is set in it. A link to a block explorer, to X or to the code opens another site, which then sees your visit. Fonts and pictures come from this site itself.",
    ],
  ],
});

const PAPER = [
  "Paper session",
  "All balances, fills, charts and positions in the paper terminal are illustrative. Paper USDC has no monetary value. The paper terminal sends no transaction to a chain.",
];
const MARKS = [
  "Names and marks",
  "Company and fund names identify the underlying assets. The editorial photographs are original visual studies. No affiliation or endorsement by the issuers, chain, or oracle providers is represented: Base, Coinbase, Circle and Chainlink have neither reviewed nor approved Closari.",
];

export const terms = (site) => ({
  title: "Terms & risks",
  intro: "What Closari is today, and what you can lose with it.",
  sections: [
    [
      "New software, no outside audit",
      `This is a small launch of new software. ${CONTRACT_REVIEW} There has been no legal review of Closari. A fault in the contracts, the site or the services can cost you money, up to everything that you put in.`,
    ],
    [
      "What a trade can lose",
      "A position can lose everything that you paid for it. If your outcome does not win, its shares pay nothing. If a market voids, what you get back can be less than what you paid: after a tie, a dividend or a split each share pays its opening price, and whoever paid more loses the difference.",
    ],
    ["The stock tokens", `${stockTokens(site)} ${TOKEN_PRICE}`],
    ["Trust in Coinbase", COINBASE_TRUST],
    ["The price that counts", CLOSE_DISTANCE],
    ["What a pool deposit can lose", `${LOSE_ALL} ${SIMULATION}`],
    ["What the team can do", `${CHANGES} ${GUARDIAN_VOID} ${CLOSING}`],
    [
      "What can change or stop",
      `The fees, sizes and strikes of new markets can change; a market that is listed keeps its own. The site, the API and the relayer can stop at any time. If the chain stops or is slow, trades, claims and withdrawals have to wait, and a day that nobody can settle within two hours of the bell voids. ${CHAIN_CLOCK} The contracts stay on the chain, and the page “If Closari stops” says how to sell, claim and withdraw without us.`,
    ],
    [
      "Where it is closed",
      `Buying and pool deposits are closed on this site and in the API for visitors from ${BLOCKED_PLACES}. They are closed as well when the country cannot be determined. Selling, claiming and withdrawing stay open everywhere. The check goes by your IP address. That it lets you through does not mean that the laws of your place allow it: you have to know that yourself.`,
    ],
    [
      "No offer and no advice",
      "Nothing on this site is an offer, a recommendation, or investment, legal or tax advice. A price here is what the market maker asks at that moment and not a forecast by Closari.",
    ],
    PAPER,
    MARKS,
  ],
});

/** The paper demo's own texts: it keeps everything in the browser. */
export const paperPrivacy = {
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
};
export const paperTerms = {
  title: "Preview terms",
  intro: "What the paper terminal is, and what to know about Closari itself.",
  sections: [
    PAPER,
    [
      "Status",
      "Closari is new. The contracts have not had an external review yet. The fees, sizes and strikes of new markets can change.",
    ],
    MARKS,
  ],
};
