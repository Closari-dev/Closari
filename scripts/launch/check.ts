// May the launch go on (M8 spec §10.1)?
//
//   bun run launch:check --offline [--manifest <path>]   before the deploy: the manifest, the replay, the licence, the commit
//   bun run launch:check --live [--manifest <path>]      before listing starts: the same, and the chain, the services, the host
//
// It prints every item with what is missing and who supplies it, and ends with 0 only when nothing is. What it cannot read is
// a failure, never a pass. A few things show on the host or on a phone only: it asks a person for each, and takes only "yes".
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hideUrl, housePoolAbi, leftOut, steps, strikes } from "@closari/core";
import { createPublicClient, isAddressEqual, type PublicClient } from "viem";
import { CHAIN_ID, CHAIN_NAME, SECOND_RPC } from "./chain.ts";
import { checkCode, deployedContracts, deployValues, stakingContract } from "./code.ts";
import { type Repository, readRepository } from "./deploy.ts";
import { coreViewsProblem } from "./deployed-docs.ts";
import {
  apiOf,
  capProblem,
  disclosureProblem,
  GET,
  type Get,
  openingCommand,
} from "./deposit-cap.ts";
import { type Due, dueSoon } from "./due.ts";
import { buildFolder, buildPlain } from "./forge.ts";
import { type CompleteManifest, readManifest } from "./input.ts";
import { leftOutAhead } from "./left-out-days.ts";
import { licenceHeaders, licenceProblem, licenceText, readFrozen, sourcesHash } from "./licence.ts";
import { liveProblem } from "./live.ts";
import {
  depositorOf,
  isPlaceholder,
  LAUNCH_PERIOD_DAYS,
  type LaunchManifest,
  loadManifest,
  manifestNotices,
  manifestProblems,
} from "./manifest.ts";
import { type Open, openDeployment, readState, runCommand } from "./open.ts";
import { coinbaseProblem, outsideFindings } from "./outside.ts";
import { patient } from "./pace.ts";
import { LEAST_STEPS } from "./pool.ts";
import { bountyLevel, dayNeeds } from "./pool-level.ts";
import { postConfig } from "./post-config.ts";
import { CONTRACTS_DIR, predict, predictionsProblem, sameAddresses } from "./predict.ts";
import { sha256Of } from "./sha256.ts";
import { viewFaults } from "./stock-views.ts";
import { ask, complain, errorText, oneLine, say } from "./terminal.ts";
import { usdc } from "./words.ts";

const ROOT = join(CONTRACTS_DIR, "..");

/** `problem` is null when the item is in order. `later` ones do not hold back the launch day. */
export type Finding = {
  item: string;
  problem: string | null;
  owner: "team" | "tooling";
  later?: boolean;
  /** The launch goes without it, and somebody has accepted that. */
  notice?: string;
};
const withNotice = (finding: Finding, notice: string | null): Finding =>
  notice && finding.problem === null ? { ...finding, notice } : finding;
const item = (name: string, owner: Finding["owner"], problem: string | null): Finding => ({
  // Part of it can be what a service has answered.
  ...{ item: name, owner, problem: problem === null ? null : oneLine(problem) },
});

// ------------------------------------------------------------------------------------------------------- before the deploy

/** The band that the site, the guides and the MCP texts state: 0.5%. They do not read it per stock. */
const PUBLIC_TIE_BAND_BPS = 50;
/** The replay that counts: 30 full trading days for every stock (M8 spec §6.2). */
const REPLAY_DAYS = 30;

export type Report = { name: string; sha256: string; json: ReplayReport };
/** Every rule that the report has to have measured and met. A report without one of them says nothing about it. */
const REPLAY_GATES = [
  ...["closed-from-a-round", "day-voids", "above-ties", "logic-mismatches", "fork-mismatches"],
  "pool-loss-above-budget",
] as const;
export type ReplayReport = {
  /** The reports of the time before Base name none. */
  chain?: { id: number; name: string };
  window: { end: string; days: number };
  source: { contracts: { tree: string } };
  passed: { launch: boolean };
  sections: {
    profile: string;
    stocks: string[];
    strikeBps: number[];
    edgeBps: number[];
    budget: string | number;
    gates: { id: string; name: string; status: string; basis?: string }[];
    byStock: { ticker: string; tokenDays: number }[];
  }[];
  unknownTokenDays: unknown[];
  /** What a longer window gave, for information: the launch window is the one that is signed. */
  longer?: {
    window: { from: string; end: string; days: number };
    aboveTies?: { name: string; status: string; value: number; limit: number };
  };
};
const list = (x: readonly unknown[]) => [...x].map(String).sort().join();

/** What speaks against the report that the manifest signs; null when nothing does. */
export function replayProblem(
  m: LaunchManifest,
  reports: readonly Report[],
  contractsTrees: readonly string[],
): string | null {
  const { reportHash, windowEnd } = m.signoffs.replay;
  if (isPlaceholder(reportHash)) return "no report is signed off";
  const found = reports.find(({ sha256 }) => `sha256:${sha256}` === reportHash.toLowerCase());
  if (!found)
    return `the signed report is not in replay/reports. There: ${reports.map((r) => `${r.name} sha256:${r.sha256}`).join(", ") || "none"}`;
  const { json } = found;
  // Another chain has other feeds and other tokens, so nothing else in it counts.
  if (json.chain?.id !== CHAIN_ID)
    return `${found.name} is a replay of ${json.chain ? `${oneLine(json.chain.name)} (${json.chain.id})` : "the old chain: it names none"}, and the launch is on ${CHAIN_NAME} (${CHAIN_ID})`;
  const section = json.sections.find(({ profile }) => profile === "launch");
  if (!section) return `${found.name} has no section for the launch profile`;
  const wrong = [
    json.window.end !== windowEnd &&
      `it ends on ${json.window.end}, and the manifest says ${windowEnd}`,
    json.window.days !== REPLAY_DAYS && `it covers ${json.window.days} days, not ${REPLAY_DAYS}`,
    !contractsTrees.includes(json.source.contracts.tree) &&
      "it ran on other contracts than this commit's",
    list(section.stocks) !== list(Object.keys(m.assets)) &&
      `it has the stocks ${section.stocks.join(", ")}, and the manifest has ${Object.keys(m.assets).join(", ")}`,
    list(section.strikeBps) !== list([m.template.strikeBps].flat()) && "it has other strikes",
    list(section.edgeBps) !== list([m.template.edgeBps].flat()) && "it has other range edges",
    String(section.budget) !== String(m.canary.budgetAbove) && "it has other budgets",
    json.unknownTokenDays.length > 0 && "days are missing in it",
    ...section.byStock
      .filter(({ ticker }) => ticker in m.assets)
      .map((s) => s.tokenDays !== REPLAY_DAYS && `${s.ticker} has ${s.tokenDays} days`),
    ...REPLAY_GATES.map(
      (id) => !section.gates.some((g) => g.id === id) && `the gate ${id} was not measured`,
    ),
    ...section.gates.map((g) => g.status !== "pass" && `the gate "${g.name}" is not met`),
    !json.passed.launch && "it did not pass",
  ].filter((x) => typeof x === "string");
  return wrong.length ? `${found.name}: ${[...new Set(wrong)].join("; ")}` : null;
}

/** What the signed report says about a longer window that missed a limit: no fault of the signed one, and not to be hidden. */
export function replayNotice(m: LaunchManifest, reports: readonly Report[]): string | null {
  const { reportHash } = m.signoffs.replay;
  const signed = reports.find(
    ({ sha256 }) => !isPlaceholder(reportHash) && `sha256:${sha256}` === reportHash.toLowerCase(),
  );
  const longer = signed?.json.longer;
  const ties = longer?.aboveTies;
  if (!longer || !ties || ties.status === "pass") return null;
  const share = (x: number) => `${(100 * x).toFixed(1)}%`;
  return `over ${longer.window.days} trading days, from ${longer.window.from} to ${longer.window.end}, "${ties.name}" was ${share(ties.value)}, above the limit of ${share(ties.limit)}. The signed window of ${REPLAY_DAYS} days meets it`;
}

/** What is missing in the list of known ex-days (packages/core/src/calendar/steps.ts) for these stocks; null when nothing is.
 *  A dividend or split step gives no notice on the token, so only that list warns of one. */
export function exDaysProblem(m: LaunchManifest, now: number): string | null {
  const wrong = Object.entries(m.assets).flatMap(([ticker, { token }]) => {
    const check = steps.stepCheckOf(token);
    if (!check) return [`${ticker} has no entry in STEP_CHECKS`];
    return steps.checkedDaysLeft(check, now) < 0
      ? [`${ticker} was checked only until ${check.checkedUntil}`]
      : [];
  });
  return wrong.length ? `packages/core/src/calendar/steps.ts: ${wrong.join("; ")}` : null;
}

/**
 * The days on which a stock must not be listed: the next known one with its source, or that somebody has to look it up. An open
 * question holds nothing back, and it is never said to be "none".
 */
export function leftOutFindings(tickers: readonly string[], now: number): Finding[] {
  const today = Math.floor(now / 86_400);
  const open = leftOut.openQuestions(today);
  return tickers.map((ticker): Finding => {
    const [next] = leftOutAhead(ticker, today);
    const questions = open.filter((q) => q.ticker === ticker);
    const notice = [
      ...(next
        ? [
            `the next one is ${next.day}, ${next.reason} (${next.source}). Is it left out on the chain? launch:batch --skip-next`,
          ]
        : []),
      ...questions.map((q) => `OPEN, ${q.reason}: ${q.note} (${q.source})`),
    ].join(". ");
    return { ...item(`days to leave out, ${ticker}`, "team", null), ...(notice ? { notice } : {}) };
  });
}

/** What the site says about the launch, as this commit builds it (apps/site/src/markets.js). */
export type SiteFacts = {
  launch: {
    budget: number;
    pool: number;
    tickers: readonly string[];
    fullFeeBps: number;
    /** So many weeks after the first trading day. The manifest's check holds its date to the same. */
    fullFeeWeeks: number;
  };
  baseFeeBps: number;
};
const siteFacts = (): SiteFacts =>
  import.meta.require(join(ROOT, "apps/site/src/markets.js")) as SiteFacts;
/** What the site says and the manifest does not: a value that was changed in one of the two only. */
export function siteProblem(m: LaunchManifest, { launch, baseFeeBps }: SiteFacts): string | null {
  const units = (x: string) => (isPlaceholder(x) ? x : Number(x) / 1e6);
  const pairs: [string, unknown, unknown][] = [
    ["a market's budget", launch.budget, units(m.canary.budgetAbove)],
    ["the pool", launch.pool, units(m.pool.openingAmount)],
    ["the stocks", launch.tickers.join(", "), Object.keys(m.assets).join(", ")],
    ["the first fee in bps", baseFeeBps, m.fees.launchPeriod.baseFeeBps],
    ["the full fee in bps", launch.fullFeeBps, m.fees.baseFeeBps],
    ["the days until the full fee", launch.fullFeeWeeks * 7, LAUNCH_PERIOD_DAYS],
  ];
  const wrong = pairs.flatMap(([what, site, own]) =>
    isPlaceholder(own) || site === own
      ? []
      : [`${what} is ${site} there and ${own} in the manifest`],
  );
  return wrong.length ? `apps/site/src/markets.js: ${wrong.join("; ")}` : null;
}

export type Offline = {
  /** Unix seconds. */
  now: number;
  manifest: LaunchManifest;
  /** The sha256 of its file; null when it comes from no file. */
  manifestSha256: string | null;
  reports: readonly Report[];
  /** Git's names for contracts/src as this commit has it: with the licence, and as it was reviewed (licence.ts). */
  contractsTrees: readonly string[];
  headers: ReadonlyMap<string, string | null>;
  licenceText: string;
  site: SiteFacts;
  repository: Pick<Repository, "changed" | "ci" | "predictions">;
};
const licenceOf = (m: LaunchManifest, { headers, licenceText }: Offline): string | null => {
  const { spdx } = m.signoffs.licence;
  return isPlaceholder(spdx) ? "no licence is chosen" : licenceProblem(spdx, headers, licenceText);
};
const sameAccount = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
export async function offlineFindings(world: Offline): Promise<Finding[]> {
  const { manifest: m, repository } = world;
  const problems = manifestProblems(m).map(
    (p): Finding => ({ ...item(p.item, p.owner, p.what), later: p.later ?? false }),
  );
  const bands = Object.entries(m.assets).filter(([, a]) => a.tieBandBps !== PUBLIC_TIE_BAND_BPS);
  const { externalReview } = m.signoffs;
  const accounts = [m.deployer, m.clsr.stakingDeployer];
  const isPredicted =
    !accounts.some(isPlaceholder) &&
    repository.predictions.some((p) =>
      sameAddresses(
        p,
        predict(m.deployer as `0x${string}`, m.clsr.stakingDeployer as `0x${string}`),
      ),
    );
  const reviewed = repository.predictions.find((p) => sameAccount(p.deployer, m.deployer));
  const isOther =
    world.manifestSha256 !== null && reviewed?.manifestSha256 !== world.manifestSha256;
  const viewless = repository.predictions.some((p) =>
    Object.keys(m.assets).some((ticker) => !p.views?.[ticker]),
  );
  return [
    ...(problems.some(({ later }) => !later)
      ? problems
      : [item("manifest", "team", null), ...problems]),
    item(
      "public texts",
      "tooling",
      bands.length
        ? `they state a tie band of 0.5%, and ${bands.map(([t]) => t).join(", ")} has another one`
        : siteProblem(m, world.site),
    ),
    ...manifestNotices(m).map(
      ({ item: name, notice }): Finding => ({ ...item(name, "team", null), notice }),
    ),
    withNotice(
      item("replay", "team", replayProblem(m, world.reports, world.contractsTrees)),
      replayNotice(m, world.reports),
    ),
    item("licence", "team", licenceOf(m, world)),
    item("ex-days", "tooling", exDaysProblem(m, world.now)),
    ...leftOutFindings(Object.keys(m.assets), world.now),
    item(
      "external review",
      "team",
      externalReview.accepted === undefined
        ? "this check cannot read a review report: compare its hash by hand, or accept a launch without one"
        : null,
    ),
    item(
      "prediction",
      "tooling",
      predictionsProblem(repository.predictions) ??
        (isPredicted && !viewless
          ? isOther
            ? `it was made with another manifest, sha256 ${reviewed?.manifestSha256 ?? "unknown"}, and this one is ${world.manifestSha256}: take that file, or bun run launch:predict again`
            : null
          : "bun run launch:predict, review the addresses, commit them"),
    ),
    item(
      "commit",
      "tooling",
      repository.changed ? `commit or remove: ${repository.changed}` : await repository.ci(),
    ),
  ];
}

export function readOffline(manifest: LaunchManifest, path?: string): Offline {
  const reports = join(ROOT, "replay/reports");
  const git = Bun.spawnSync(["git", "rev-parse", "HEAD:contracts/src"], { cwd: ROOT });
  const tree = git.exitCode === 0 ? git.stdout.toString().trim() : "unknown";
  const frozen = readFrozen();
  // A replay of the reviewed sources counts for this commit only while nothing but the licence was added to them.
  const same = tree === frozen.tree && sourcesHash() === frozen.sourcesSha256;
  return {
    now: Math.floor(Date.now() / 1_000),
    manifest,
    manifestSha256: path ? sha256Of(readFileSync(path)) : null,
    reports: (existsSync(reports) ? readdirSync(reports) : [])
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        // Git may have changed the line ends of a text file on this computer: the hash is the one of the committed file.
        const text = readFileSync(join(reports, name), "utf8").replaceAll("\r\n", "\n");
        return { name, sha256: sha256Of(text), json: JSON.parse(text) as ReplayReport };
      }),
    contractsTrees: same ? [tree, frozen.reviewedTree] : [tree],
    headers: licenceHeaders(),
    licenceText: licenceText(),
    site: siteFacts(),
    repository: readRepository(),
  };
}

// ----------------------------------------------------------------------------------------------------- before listing starts

/** Runs one check. An error is a failure of its item, and the other items are checked all the same. */
async function measure(
  name: string,
  owner: Finding["owner"],
  check: () => Promise<string | null>,
): Promise<Finding> {
  try {
    return item(name, owner, await check());
  } catch (e) {
    return item(name, owner, `could not be checked: ${errorText(e)}`);
  }
}

/** A closed pool is no fault, whether the manifest wants it or the owner has not opened it yet. */
export function closedFinding(cap: bigint | null, wanted: bigint): Pick<Finding, "notice"> {
  if (cap !== 0n) return {};
  return wanted === 0n
    ? { notice: "they are closed, as the manifest says" }
    : {
        notice: `they are closed. Once the pool page has been looked at and the legal yes is there: ${openingCommand(wanted)}`,
      };
}

/** The contracts, the settings and the money. */
export async function chainFindings(
  open: Open,
  path: string | undefined,
  print: (line: string) => void,
): Promise<Finding[]> {
  const { client, manifest: m, deployment, mode, url } = open;
  const { addresses: a, staking } = deployment;
  let cap: bigint | null = null;
  // Set by "money", whose finding is made first.
  let fundNotice: string | null = null;
  let due: Due[] = [];
  const findings = [
    await measure("contracts", "tooling", async () => {
      await buildPlain(mode, url, () => {});
      const out = buildFolder(mode, "plain");
      const contracts = deployedContracts(a, deployValues(m), out);
      if (staking) contracts.push(stakingContract(a.staking, staking.token, a.timelock));
      const found = await checkCode(client, contracts, a, out);
      return found.length
        ? `${found.map((f) => f.contract).join(", ")} differ from this build`
        : null;
    }),
    await measure("views", "tooling", async () => (await viewFaults(open)).join("; ") || null),
    await measure("settings", "team", async () =>
      (await postConfig(path, { budgets: "canary" }, print))
        ? null
        : "launch:post-config fails: see above",
    ),
    withNotice(
      await measure("money", "team", async () => {
        const { pool, bountyFund, config, delay } = await readState(open, true);
        if (!config) throw new Error("the settings were not read");
        const { timestamp } = await open.client.getBlock({ blockNumber: open.block });
        fundNotice = bountyLevel(bountyFund, config, Number(timestamp)).warning;
        due = dueSoon(m, config.fees[0], delay, timestamp);
        const holds = pool.freeCash + pool.reserved - pool.queued;
        const { needed } = dayNeeds(config);
        if (holds < needed)
          return `the pool holds ${usdc(holds)} without what waits in the queue, and the launch day needs ${usdc(needed)}`;
        return bountyFund === 0n ? "the bounty fund is empty: launch:batch --bounties" : null;
      }),
      fundNotice,
    ),
    {
      ...(await measure("deposits", "team", async () => {
        const { pool } = await readState(open, false);
        const wanted = BigInt(m.pool.depositCap);
        cap = pool.cap;
        return capProblem(pool.cap, wanted);
      })),
      // Markets do not wait for deposits.
      ...closedFinding(cap, BigInt(m.pool.depositCap)),
    },
    await measure("markets", "tooling", () => marketsProblem(client, m)),
  ];
  return [
    ...findings,
    ...due.map(({ item: name, text }) => ({ ...item(name, "team", null), notice: text })),
  ];
}

const feedAbi = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;
/** At today's prices every strike and every range edge of the template must stand apart, or a market does not open. */
export async function marketsProblem(
  client: Pick<PublicClient, "readContract">,
  m: CompleteManifest,
): Promise<string | null> {
  const lines: string[] = [];
  for (const [ticker, { clFeed, tickPrice8 }] of Object.entries(m.assets)) {
    const read = { address: clFeed, abi: feedAbi, functionName: "latestRoundData" } as const;
    const [, price] = await client.readContract(read);
    const tick = BigInt(tickPrice8);
    const least = LEAST_STEPS * tick;
    if (price < least)
      lines.push(
        `${ticker} at ${Number(price) / 1e8} USD is under ${Number(least) / 1e8} USD, and nothing was checked for that: lower its tick`,
      );
    const { strikeBps, edgeBps } = m.template;
    const collapsed = [strikeBps, edgeBps].flatMap((bps) => strikes.positional(price, bps, tick));
    if (collapsed.some((s) => s === 0n))
      lines.push(
        `${ticker} at ${Number(price) / 1e8} USD does not open every market: lower its tick`,
      );
  }
  return lines.length ? lines.join("; ") : null;
}

/** A second provider has the same chain and is not far behind. */
export async function secondRpcProblem(
  primary: Pick<PublicClient, "getBlock" | "getBlockNumber">,
  second: Pick<PublicClient, "getBlock" | "getChainId">,
): Promise<string | null> {
  if ((await second.getChainId()) !== CHAIN_ID) return "it is of another chain";
  // Some minutes back, so that both have the block.
  const blockNumber = (await primary.getBlockNumber({ cacheTime: 0 })) - 1_000n;
  const [x, y] = await Promise.all([
    primary.getBlock({ blockNumber }),
    second.getBlock({ blockNumber }),
  ]);
  return x.hash === y.hash ? null : `the two providers disagree about block ${blockNumber}`;
}

type Json = Record<string, unknown>;
/** What the public pages and answers say, seen from here. */
export async function serviceFindings(
  m: CompleteManifest,
  chain: { freeCash: () => Promise<bigint> },
  get: Get = GET,
): Promise<Finding[]> {
  const { site, mcp } = m.service.domains;
  const answer = async (path: string): Promise<{ data: Json; meta: Json }> => {
    const url = `${apiOf(m.service.domains)}${path}`;
    const response = await get(url);
    if (response.status !== 200) throw new Error(`${url} answers ${response.status}`);
    return (await response.json()) as { data: Json; meta: Json };
  };
  const { relayer } = m.service;
  return [
    await measure("site", "team", async () => {
      const response = await get(`https://${site}/`);
      if (response.status !== 200) return `https://${site}/ answers ${response.status}`;
      const html = await response.text();
      return response.headers.has("content-security-policy") ||
        /Content-Security-Policy/i.test(html)
        ? null
        : "it has no content security policy";
    }),
    await measure("API", "tooling", async () => {
      const { data, meta } = await answer("/status");
      if (meta.chainId !== CHAIN_ID) return `it serves chain ${meta.chainId}`;
      if (data.health !== "ok") return `its health is ${data.health}`;
      const caps = (data.relay as { caps?: Json } | undefined)?.caps ?? {};
      const wanted: Json = {
        ...{ perAccount: relayer.perAccountDay, trades: relayer.dailyMax },
        ...{ gasWei: relayer.dailyGasWei, maxGasPerTrade: relayer.maxGas },
      };
      const wrong = Object.keys(wanted).filter((key) => String(caps[key]) !== String(wanted[key]));
      return wrong.length
        ? `the relayer's limits differ from the manifest: ${wrong.join(", ")}`
        : null;
    }),
    await measure("API's contracts", "tooling", async () => {
      const { data } = await answer("/pool");
      const { depositor } = (data.funding ?? {}) as { depositor?: `0x${string}` };
      if (!depositor || !isAddressEqual(depositor, depositorOf(m)))
        return "it names another depositor: it watches other contracts";
      const cash = await chain.freeCash();
      return String(data.freeCash) === String(cash)
        ? null
        : `it says that the pool has ${data.freeCash} of free cash, and the chain says ${cash}`;
    }),
    ...(m.pool.depositCap === "0"
      ? []
      : [
          await measure("risks for depositors", "tooling", () =>
            disclosureProblem(m.service.domains, depositorOf(m), get),
          ),
        ]),
    await measure("launch date", "tooling", async () => {
      const { data } = await answer("/stats");
      return data.from === m.launchDate && data.phase === "launched"
        ? null
        : `the statistics count from ${data.from} (${data.phase}): set LAUNCH_DATE=${m.launchDate}`;
    }),
    await measure("MCP server", "tooling", async () => {
      const { status } = await get(`https://${mcp}/mcp`);
      // A plain read is no MCP request: the server refuses it, and that shows that it is there.
      return status < 500 && status !== 404 ? null : `https://${mcp}/mcp answers ${status}`;
    }),
  ];
}

/** What only a person can see. Each question is answered with "yes" when it is so. */
type Question = [name: string, owner: Finding["owner"], question: string];
/** What the manifest says is missing is a notice, and nobody is asked to confirm that it is there. */
export const questionsOf = ({ service }: Pick<LaunchManifest, "service">): Question[] => [
  [
    "host",
    "team",
    service.backupTarget === null
      ? "On the host, `switch-to-mainnet.sh --dry-run` named nothing MISSING but the backup"
      : service.backupTarget.startsWith("pull")
        ? "On the host, `switch-to-mainnet.sh --dry-run` named nothing MISSING, a backup is younger than 26 hours, and its line `Last fetch:` shows a time in the last 3 days"
        : "On the host, `switch-to-mainnet.sh --dry-run` named nothing MISSING, and a backup is younger than 26 hours",
  ],
  [
    "alerts",
    "team",
    "A test alert of each webhook has arrived on a phone, and a signer of the guardian has confirmed that they get the critical ones",
  ],
  [
    "outside watch",
    "team",
    "The uptime provider asks for the status page and has reported no fault",
  ],
  ...(service.hotSpare === null
    ? []
    : [
        [
          "spare keeper",
          "team",
          "The spare keeper is ready on other infrastructure, with a key of its own and ETH",
        ] satisfies Question,
      ]),
  ["wallets", "team", "The keeper and the relayer have their ETH on Base, not on another chain"],
];
export const personFindings = (
  m: Pick<LaunchManifest, "service">,
  ask: (question: string) => string | null,
): Finding[] =>
  questionsOf(m).map(([name, owner, question]) =>
    item(
      name,
      owner,
      ask(`${question}. Is that so? yes or no`)?.trim().toLowerCase() === "yes"
        ? null
        : `not confirmed: ${question}`,
    ),
  );

// -------------------------------------------------------------------------------------------------------------- the command

/** The findings as text, and whether the launch may go on. */
export function report(findings: readonly Finding[]): { lines: string[]; passed: boolean } {
  const open = findings.filter((f) => f.problem !== null);
  const now = open.filter((f) => !f.later);
  const later = open.filter((f) => f.later);
  const line = (f: Finding) => `  ${f.owner.padEnd(8)} ${f.item}: ${f.problem}`;
  return {
    passed: now.length === 0,
    lines: [
      ...findings.filter((f) => f.problem === null && !f.notice).map((f) => `ok   ${f.item}`),
      ...findings.filter((f) => f.notice).map((f) => `NOTICE ${f.item}: ${f.notice}`),
      ...(now.length ? ["", `NOT YET: ${now.length} open`, ...now.map(line)] : []),
      ...(later.length ? ["", "needed later, not for the launch day:", ...later.map(line)] : []),
      "",
      now.length ? "the launch does not go on" : "nothing speaks against going on",
    ],
  };
}

const USAGE = "usage: bun run launch:check --offline|--live [--manifest <path>]";
export function parseCheck(
  argv: readonly string[],
): { live: boolean; manifest: string | undefined } | string {
  const [mode, option, manifest, ...rest] = argv;
  if (mode !== "--offline" && mode !== "--live") return USAGE;
  if (option !== undefined && (option !== "--manifest" || !manifest || rest.length)) return USAGE;
  return { live: mode === "--live", manifest };
}

if (import.meta.main) {
  const parsed = parseCheck(process.argv.slice(2));
  if (typeof parsed === "string") {
    complain(parsed);
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      const path = parsed.manifest ?? process.env.LAUNCH_MANIFEST;
      if (!path) throw new Error("no launch manifest: give its path, or set LAUNCH_MANIFEST");
      const findings = await offlineFindings(readOffline(loadManifest(path), path));
      say(`manifest       sha256 ${sha256Of(readFileSync(path))}`);
      if (!parsed.live)
        findings.push(
          await measure("Coinbase's list", "team", () => coinbaseProblem(loadManifest(path))),
        );
      if (parsed.live) {
        const second = process.env[SECOND_RPC];
        if (second) hideUrl(second);
        const open = await openDeployment(path, say);
        const { client, manifest, deployment } = open;
        const pool = { address: deployment.addresses.pool, abi: housePoolAbi } as const;
        const { manifest: own } = readManifest(path);
        findings.push(
          ...(await outsideFindings(client, own, { isUnused: false })).map(
            ({ item: name, problem, notice }): Finding => ({
              ...item(name, "team", problem),
              ...(notice ? { notice } : {}),
            }),
          ),
          ...(await chainFindings(open, path, say)),
          await measure("the contracts on the real chain", "tooling", () =>
            liveProblem(open.url, own, buildFolder(open.mode, "plain")),
          ),
          await measure("core's list of stocks", "tooling", async () =>
            coreViewsProblem(deployment.views),
          ),
          await measure("second RPC", "team", async () =>
            second
              ? secondRpcProblem(client, createPublicClient({ transport: patient(second) }))
              : `set ${SECOND_RPC} to the second provider's URL`,
          ),
          ...(await serviceFindings(manifest, {
            freeCash: () => client.readContract({ ...pool, functionName: "freeCash" }),
          })),
          ...personFindings(manifest, ask),
        );
      }
      const { lines, passed } = report(findings);
      for (const line of lines) say(line);
      return passed;
    });
}
