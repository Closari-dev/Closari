// README, CHANGELOG and AGENTS on the day of the deploy: the status, and the table of the contracts' addresses, taken from the
// record that launch:deploy writes. Nobody types an address.
//
//   bun run launch:docs [--date YYYY-MM-DD]       from contracts/deployments/4663.json
//   bun run launch:docs --predicted [--date ...]  before the deploy, from the first entry of 4663.predicted.json
//
// Run again after the deploy: when the spare deployer was used, or a date moved, the texts follow.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAddress } from "viem";
import example from "../../infra/launch/manifest.example.json";
import { readDeployment } from "./deploy.ts";
import { DEPLOYED_PATH } from "./files.ts";
import { type Addresses, readPredictions } from "./predict.ts";
import { complain, errorText, say } from "./terminal.ts";

const ROOT = join(import.meta.dir, "../..");
export const EXPLORER = "https://robinhoodchain.blockscout.com";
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
  ["allowList", "`StockTokenAllowList`", "Which tokens are genuine stock tokens"],
  ["timelock", "`Timelock`", "Every change of a setting waits here"],
  ["marketSettlement", "`MarketSettlement`", "Library of the markets"],
  ["priorMath", "`PriorMath`", "Library of the factory"],
  ["staking", "`ClsrStaking`", RESERVED],
];

/** `hasStaking`: launch:deploy --staking has put the contract there. */
export function addressTable(addresses: Addresses, hasStaking: boolean): string {
  const rows = NAMES.map(([key, name, what]) => {
    const a = getAddress(addresses[key]);
    return `| ${name} | [\`${a}\`](${EXPLORER}/address/${a}) | ${what === RESERVED && hasStaking ? "Stakes of $CLSR" : what} |`;
  });
  return ["| Contract | Address | |", "|---|---|---|", ...rows].join("\n");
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
> **Deployed on Robinhood Chain on ${deployed}, first trading day ${FIRST_DAY}.** The contracts have not had an external
> review yet, and you can lose everything that you put in. The website in this repo is a paper-trading terminal with
> illustrative prices by default; a separate build connects a wallet to the network it is configured for. The fees, sizes
> and strikes below can change for new markets.
`,
    "the README's notice",
  );
  const section = `${START}
## Contracts on Robinhood Chain (4663)

${addressTable(addresses, hasStaking)}

The record of the deploy, with the transactions and the commit, is
[\`contracts/deployments/4663.json\`](contracts/deployments/4663.json).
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
        "The contracts are on Robinhood Chain (`contracts/deployments/4663.json`).",
      )
    : text;

/** The record of the deploy; before it, the first prediction. */
export function sourceOf(predicted: boolean): {
  addresses: Addresses;
  hasStaking: boolean;
  from: string;
} {
  if (predicted) {
    const [first] = readPredictions();
    if (!first) throw new Error("4663.predicted.json is empty");
    return {
      addresses: first.addresses,
      hasStaking: false,
      from: "4663.predicted.json, the first entry",
    };
  }
  if (!existsSync(DEPLOYED_PATH))
    throw new Error(
      "contracts/deployments/4663.json is missing: nothing is deployed yet (--predicted?)",
    );
  const { addresses, staking } = readDeployment(DEPLOYED_PATH);
  return { addresses, hasStaking: staking !== null, from: "4663.json" };
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const at = argv.indexOf("--date");
    const date = at < 0 ? new Date().toISOString().slice(0, 10) : (argv.splice(at, 2)[1] ?? "");
    if (!/^20\d\d-\d\d-\d\d$/.test(date) || argv.some((a) => a !== "--predicted"))
      throw new Error("usage: bun run launch:docs [--predicted] [--date YYYY-MM-DD]");
    const { addresses, hasStaking, from } = sourceOf(argv.includes("--predicted"));
    const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
    const next = {
      "README.md": readme(read("README.md"), addresses, date, hasStaking),
      "CHANGELOG.md": changelog(read("CHANGELOG.md"), date),
      "AGENTS.md": agents(read("AGENTS.md")),
    };
    for (const [f, text] of Object.entries(next)) writeFileSync(join(ROOT, f), text);
    say(`wrote ${Object.keys(next).join(", ")} with the addresses of ${from}`);
  } catch (e) {
    complain(errorText(e));
    process.exitCode = 1;
  }
}
