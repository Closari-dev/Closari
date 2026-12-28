// README, CHANGELOG and AGENTS on the day of the deploy: the status, and the table of the contracts' addresses, taken from the
// record that launch:deploy writes. The views of the stocks also go into core's list (packages/core/src/chain.ts), from which
// the site and the services know which stock a market is on. Nobody types an address.
//
//   bun run launch:docs [--date YYYY-MM-DD]       from contracts/deployments/8453.json
//   bun run launch:docs --predicted [--date ...]  before the deploy, from the first entry of 8453.predicted.json
//
// Run again after the deploy: when the spare deployer was used, or a date moved, the texts follow.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chain } from "@closari/core";
import { type Address, getAddress, type Hex, isAddressEqual } from "viem";
import example from "../../infra/launch/manifest.example.json";
import { CHAIN_ID, CHAIN_NAME, EXPLORER } from "./chain.ts";
import { readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH } from "./files.ts";
import { type Addresses, readPredictions, type Views } from "./predict.ts";
import { complain, errorText, say } from "./terminal.ts";

const ROOT = join(import.meta.dir, "../..");
/** The first trading day, as in the launch manifest. */
export const FIRST_DAY = example.launchDate;

const RESERVED = "Reserved address: no contract is there until $CLSR staking opens";
const NAMES: readonly (readonly [keyof Addresses, string, string])[] = [
  [
    "factory",
    "`MarketFactory`",
    "Lists the days and makes the markets. Every other address can be read from it",
  ],
  ["marketImpl", "`LMSRMarket`", "The code that every market is a copy of; not a market itself"],
  ["oracle", "`SettlementOracle`", "Settles a day from the Chainlink round at the bell"],
  ["pool", "`HousePool`", "The pool behind the markets, and its shares"],
  ["router", "`FeeRouter`", "Splits the fees and pays the bounties"],
  ["calendar", "`ExchangeCalendar`", "Trading days and bell times"],
  ["allowList", "`StockTokenAllowList`", "Which stocks can be listed, and from which price feed"],
  ["stockViews", "`StockViews`", "Makes the view of each stock token"],
  ["timelock", "`Timelock`", "Every change of a setting waits here"],
  ["marketSettlement", "`MarketSettlement`", "Library of the markets"],
  ["priorMath", "`PriorMath`", "Library of the factory"],
  ["staking", "`ClsrStaking`", RESERVED],
];

/** `hasStaking`: launch:deploy --staking has put the contract there. */
export function addressTable(addresses: Addresses, hasStaking: boolean, views: Views = {}): string {
  const rows = NAMES.map(([key, name, what]) => {
    const a = getAddress(addresses[key]);
    return `| ${name} | [\`${a}\`](${EXPLORER}/address/${a}) | ${what === RESERVED && hasStaking ? "Stakes of $CLSR" : what} |`;
  });
  const stocks = Object.entries(views).map(([ticker, view]) => {
    const [a, token] = [
      getAddress(view),
      example.assets[ticker as keyof typeof example.assets]?.token,
    ];
    const of = token
      ? `Coinbase's token [\`${getAddress(token)}\`](${EXPLORER}/address/${getAddress(token)})`
      : "Coinbase's token";
    return `| \`StockView\` of ${ticker} | [\`${a}\`](${EXPLORER}/address/${a}) | What the contracts and their events call the token of ${ticker}. It holds nothing, and answers for ${of} |`;
  });
  return ["| Contract | Address | |", "|---|---|---|", ...rows, ...stocks].join("\n");
}

function swap(text: string, from: RegExp, to: string, what: string): string {
  if (!from.test(text)) throw new Error(`${what} is not found`);
  return text.replace(from, () => to);
}

const [START, END] = ["<!-- contracts -->", "<!-- /contracts -->"];

export function readme(
  text: string,
  addresses: Addresses,
  deployed: string,
  hasStaking = false,
  views: Views = {},
): string {
  const badge = (label: string, value: string, color: string, alt: string) =>
    `<img src="https://img.shields.io/badge/${label}-${value.replaceAll("-", "--").replaceAll(" ", "%20")}-${color}" alt="${alt}">`;
  let t = swap(
    text,
    /<img src="https:\/\/img\.shields\.io\/badge\/status-[^>]*>/,
    badge("status", "launch", "2e8b57", "Status: launch"),
    "the README's status badge",
  );
  t = swap(
    t,
    /<img src="https:\/\/img\.shields\.io\/badge\/deployed-[^>]*>/,
    badge("deployed", deployed, "2e8b57", `Deployed on ${deployed}`),
    "the README's deploy badge",
  );
  t = swap(
    t,
    /> \[!IMPORTANT\]\n(?:>[^\n]*\n)+/,
    `> [!IMPORTANT]
> **Deployed on ${CHAIN_NAME} on ${deployed}, first trading day ${FIRST_DAY}.** The contracts have not had an external
> review yet, and you can lose everything that you put in. The website in this repo is a paper-trading terminal with
> illustrative prices by default; a separate build connects a wallet to the network it is configured for. The fees, sizes
> and strikes below can change for new markets.
`,
    "the README's notice",
  );
  const section = `${START}
## Contracts on ${CHAIN_NAME} (${CHAIN_ID})

${addressTable(addresses, hasStaking, views)}

The record of the deploy, with the transactions and the commit, is
[\`contracts/deployments/8453.json\`](contracts/deployments/8453.json).
${END}
`;
  const [i, j] = [t.indexOf(START), t.indexOf(END)];
  if (i >= 0 && j > i) t = t.slice(0, i) + section + t.slice(j + END.length + 1);
  else {
    const at = t.search(/^## [^\n]*Two market formats$/m);
    if (at < 0) throw new Error('the README\'s section "Two market formats" is not found');
    t = `${t.slice(0, at)}${section}\n${t.slice(at)}`;
  }
  return swap(
    t,
    /^(\| \*\*M8\*\* \|[^\n|]*\|)[^\n|]*\|$/m,
    `${/^\| \*\*M8\*\* \|[^\n|]*\|/m.exec(t)?.[0]} ✅ deployed on ${deployed} |`,
    "the roadmap's row M8",
  );
}

export const changelog = (text: string, deployed: string): string =>
  swap(
    text,
    /^## 1\.0\.0 \([^)\n]*\)$/m,
    `## 1.0.0 (deployed on ${deployed}, first trading day ${FIRST_DAY})`,
    "the section 1.0.0 of CHANGELOG.md",
  );

export const agents = (text: string): string =>
  text.includes("The protocol is undeployed.")
    ? text.replace(
        "The protocol is undeployed.",
        "The contracts are on Base (`contracts/deployments/8453.json`).",
      )
    : text;

/**
 * Core's list of stocks with the view of each one that this deploy has. One without a view keeps none: a build cannot trade it,
 * and `coreViewsProblem` names it.
 */
export function coreViews(text: string, views: Views): string {
  let t = text;
  for (const ticker of Object.keys(views))
    if (!chain.LAUNCH_STOCKS.some((s) => s.ticker === ticker))
      throw new Error(`core's list has no ${ticker}, and the deploy has a view for it`);
  for (const { ticker } of chain.LAUNCH_STOCKS) {
    const view = views[ticker];
    const place = new RegExp(
      `(\\n    ticker: "${ticker}",\\n(?:    \\w+: [^\\n]*\\n)*?    view: )(?:null|"0x[0-9a-fA-F]{40}")`,
    );
    if (!place.test(t)) throw new Error(`the view of ${ticker} is not found in core's list`);
    t = t.replace(
      place,
      (_, before: string) => `${before}${view ? `"${getAddress(view)}"` : "null"}`,
    );
  }
  return t;
}
/** Core's constant for the staking contract: its address, and the hash of its code once it is deployed. */
export function coreStaking(text: string, address: Address, codeHash: Hex | null): string {
  const place =
    /(export const STAKING = \{\n {2}address: )"0x[0-9a-fA-F]{40}"( as `0x\$\{string\}`,\n {2}codeHash: )(?:null|"0x[0-9a-f]{64}")( as )/;
  if (!place.test(text)) throw new Error("STAKING is not found in core's chain.ts");
  return text.replace(
    place,
    (_, a: string, b: string, c: string) =>
      `${a}"${getAddress(address)}"${b}${codeHash ? `"${codeHash}"` : "null"}${c}`,
  );
}
/** Whether core's list has the views of the deploy. A build with another list cannot tell which stock a market is on. */
export function coreViewsProblem(
  views: Views,
  stocks: readonly Pick<chain.LaunchStock, "ticker" | "view">[] = chain.LAUNCH_STOCKS,
): string | null {
  const names = (list: readonly string[]) => list.join(", ");
  const extra = stocks.filter(({ ticker }) => !views[ticker]).map(({ ticker }) => ticker);
  const wrong = Object.keys(views).filter((ticker) => {
    const view = stocks.find((s) => s.ticker === ticker)?.view;
    return !view || !isAddressEqual(views[ticker] as Address, view);
  });
  const problems = [
    ...(wrong.length
      ? [
          `packages/core/src/chain.ts has not the deploy's views of ${names(wrong)}: bun run launch:docs, commit it, and build the site and the services again`,
        ]
      : []),
    ...(extra.length
      ? [
          `the site shows ${names(extra)}, which this deploy does not list: take it off LAUNCH_STOCKS in packages/core/src/chain.ts, or make its view`,
        ]
      : []),
  ];
  return problems.length ? problems.join(". ") : null;
}

/** The record of the deploy; before it, the first prediction. */
export function sourceOf(predicted: boolean): {
  addresses: Addresses;
  views: Views;
  hasStaking: boolean;
  stakingCode: Hex | null;
  from: string;
} {
  if (predicted) {
    const [first] = readPredictions();
    if (!first) throw new Error("8453.predicted.json is empty");
    return {
      addresses: first.addresses,
      views: first.views ?? {},
      hasStaking: false,
      stakingCode: null,
      from: "8453.predicted.json, the first entry",
    };
  }
  if (!existsSync(DEPLOYED_PATH))
    throw new Error(
      "contracts/deployments/8453.json is missing: nothing is deployed yet (--predicted?)",
    );
  const { addresses, views, staking } = readDeployment(DEPLOYED_PATH);
  return {
    ...{ addresses, views, hasStaking: staking !== null },
    ...{ stakingCode: staking?.codeHash ?? null, from: "8453.json" },
  };
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const at = argv.indexOf("--date");
    const date = at < 0 ? new Date().toISOString().slice(0, 10) : (argv.splice(at, 2)[1] ?? "");
    if (!/^20\d\d-\d\d-\d\d$/.test(date) || argv.some((a) => a !== "--predicted"))
      throw new Error("usage: bun run launch:docs [--predicted] [--date YYYY-MM-DD]");
    const { addresses, views, hasStaking, stakingCode, from } = sourceOf(
      argv.includes("--predicted"),
    );
    const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
    const next = {
      "README.md": readme(read("README.md"), addresses, date, hasStaking, views),
      "CHANGELOG.md": changelog(read("CHANGELOG.md"), date),
      "AGENTS.md": agents(read("AGENTS.md")),
      "packages/core/src/chain.ts": coreStaking(
        coreViews(read("packages/core/src/chain.ts"), views),
        addresses.staking,
        stakingCode,
      ),
    };
    for (const [f, text] of Object.entries(next)) writeFileSync(join(ROOT, f), text);
    say(`wrote ${Object.keys(next).join(", ")} with the addresses of ${from}`);
  } catch (e) {
    complain(errorText(e));
    process.exitCode = 1;
  }
}
