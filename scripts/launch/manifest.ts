// The launch manifest (M8 spec §8.1): every value that a mainnet deploy and launch take from the team, in one JSON file
// kept outside this repository. This module defines its shape, reads it, and lists what is missing or wrong.
// infra/launch/manifest.schema.json is generated from the zod schema below.
//
// A fault of shape (an unknown key, a wrong type, a malformed address, a secret) fails the parse. A value still marked
// REPLACE, or one that breaks a rule of the contracts or of the launch, is a problem: manifestProblems lists them all.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calendar, lmsr } from "@closari/core";
import { type Address, isAddress } from "viem";
import { z } from "zod";
import pinnedAssets from "../../contracts/config/assets.4663.json";
import { CAPS } from "./caps.ts";
import { secretIn } from "./secrets.ts";

const {
  "lib/Constants.sol": CORE,
  "MarketFactory.sol": FACTORY,
  "SettlementOracle.sol": ORACLE,
  "HousePool.sol": POOL,
  "FeeRouter.sol": ROUTER,
} = CAPS;

export const SCHEMA_PATH = join(import.meta.dir, "../../infra/launch/manifest.schema.json");
const PINNED_FILE = "contracts/config/assets.4663.json";
const PINNED: Readonly<Record<string, { token: string; clFeed: string }>> = pinnedAssets.assets;

const MIN_TIMELOCK_DELAY = 172_800;
const REPLAY_ENDS_DAYS_BEFORE_LAUNCH = 7;
/** Every value a template entry may take lies strictly between minus this and this (MarketFactory._checkBps). */
const TEMPLATE_BPS_LIMIT = 10_000;
/**
 * The least budget with which the factory opens every market. PriorMath.liquidity gives b = budget / ln(1 / p) for the
 * lowest opening price p, no price is under PRIOR_MIN, and a market whose b is under B_MIN is skipped; a token whose
 * markets are all skipped makes listDay revert.
 */
export const MIN_BUDGET = BigInt(
  lmsr.Dec.ln(new lmsr.Dec(10).pow(18).div(CORE.PRIOR_MIN.toString()))
    .mul(CORE.B_MIN.toString())
    .ceil()
    .toFixed(0),
);

// ---------------------------------------------------------------------------------------------------------- shape

const PLACEHOLDER = z.templateLiteral([z.string(), "REPLACE", z.string()]);
/** A value the team has not supplied yet: any text with REPLACE in it. */
export type Placeholder = z.infer<typeof PLACEHOLDER>;
export const isPlaceholder = (v: unknown): v is Placeholder =>
  typeof v === "string" && v.includes("REPLACE");

type RawFault = { code?: string; input?: unknown };
const must = (text: string) => (fault: RawFault) =>
  fault.input === undefined ? "is missing" : text;

/** A value of `schema`, or a placeholder until the team supplies it. `text` words the refusal of anything else. */
const open = <T extends z.ZodType>(schema: T, text: string) =>
  z.union([schema, PLACEHOLDER], { error: must(text) });
const matching = (pattern: RegExp, text: string) => open(z.string().regex(pattern, text), text);
const section = <T extends z.ZodRawShape>(shape: T) =>
  z.strictObject(shape, { error: must("must be an object") });

const ADDRESS = "must be an address, checksummed or all lower case";
const address = open(
  z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/, ADDRESS)
    .refine((v) => isAddress(v), ADDRESS)
    .refine((v) => !/^0x0{40}$/.test(v), "must not be the zero address") as unknown as z.ZodType<
    Address,
    Address
  >,
  ADDRESS,
);
// Digits are capped so that every amount fits the contracts' uint96, and a tier fits uint256.
const amount = matching(
  /^(0|[1-9][0-9]{0,27})$/,
  'must be a whole number of base units in quotes, such as "2000000" for 2 USDG',
);
const funds = matching(
  /^[1-9][0-9]{0,27}$/,
  "must be a whole number of base units in quotes, above zero",
);
const TIERS = "must be three amounts in $CLSR base units, in quotes";
const tier = matching(/^(0|[1-9][0-9]{0,76})$/, TIERS);
const whole = (least: number) => {
  const text = `must be a whole number, ${least} or more`;
  return open(z.int(text).min(least, text), text);
};
const BPS_LIST = "must be a list of whole numbers of basis points";
const bpsList = open(z.array(open(z.int(BPS_LIST), BPS_LIST)), BPS_LIST);
const DATE = "must be a date, such as 2027-02-17";
const date = open(z.iso.date(DATE), DATE);
// Some explorers' keys are capitals and digits only, so a long run of both without a break is not taken for a name.
const env = matching(
  /^(?!(?=.*[0-9])[A-Z0-9]{20,}$)[A-Z][A-Z0-9_]{1,62}$/,
  "must be the name of an environment variable, such as RPC_4663, never its value",
);
const host = matching(
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/,
  "must be a host name, such as app.example.org",
);
const TEXT = "must be a text of 1 to 200 characters";
const text = z
  .string({ error: must(TEXT) })
  .min(1, TEXT)
  .max(200, TEXT);
const HTTPS = "must be an https URL";
const QUARTERS = "must be a list of quarters, such as 2027Q1";

const multisig = (role: string) =>
  section({
    address: address.describe(`the ${role} multisig on chain 4663`),
    owners: open(z.array(address), "must be a list of addresses").describe(
      `the ${role} multisig's signers`,
    ),
    threshold: whole(1).describe(`signatures the ${role} multisig asks for`),
  });
const signed = <T extends z.ZodRawShape>(what: string, shape: T) =>
  section({
    ...shape,
    by: text.describe(`who signed off ${what}`),
    date: date.describe(`date of the sign-off of ${what}`),
  });
const reportHash = (what: string) =>
  matching(/^sha256:[0-9a-f]{64}$/, 'must be "sha256:" and 64 lower-case hex digits').describe(
    `sha256 of ${what}`,
  );
const asset = section({
  token: address.describe("the stock token"),
  clFeed: address.describe("its Chainlink proxy on chain 4663"),
  tickPrice8: whole(1).describe("strike rounding step, price with 8 decimals"),
  tieBandBps: whole(0).describe("tie band around the Chainlink price at the bell, bps"),
  volBps: whole(0).describe("daily volatility behind the opening prices, bps"),
  budgetAbove: amount.describe("launch budget of each ABOVE market, USDG base units"),
  budgetRange: amount.describe("launch budget of the RANGE market, USDG base units"),
});

export const manifestSchema = section({
  $schema: text.optional().describe("the JSON Schema file, for editors"),
  chain: section({
    id: open(z.literal(4663), "must be 4663").describe("the chain to launch on"),
    rpcEnv: env.describe("variable that holds the archive RPC URL"),
    rpcSecondaryEnv: env.describe("variable that holds the second provider's RPC URL"),
    verification: section({
      sourcify: open(z.literal(true), "must be true: Sourcify needs no key").describe(
        "verify the sources on Sourcify",
      ),
      explorerUrl: open(z.url({ protocol: /^https$/, error: HTTPS }), HTTPS)
        .optional()
        .describe("explorer API, to verify the sources there as well"),
      explorerApiKeyEnv: env.optional().describe("variable that holds the explorer's API key"),
    }),
  }),
  deployer: address.describe("fresh account that sends the deploy, then is retired"),
  multisigs: section({
    owner: multisig("owner"),
    guardian: multisig("guardian"),
    treasury: multisig("treasury"),
    seed: multisig("pool-seeding"),
  }),
  timelock: section({
    delaySeconds: whole(0).describe(`timelock delay, ${MIN_TIMELOCK_DELAY} seconds or more`),
  }),
  clsr: section({
    stakingDeployer: address.describe(
      "fresh account, not the deployer, whose contract at nonce 0 is the staking contract",
    ),
    token: address.nullable().describe("$CLSR, launched outside Closari; null until it is"),
    symbol: matching(/^\S{1,32}$/, "must be the token's symbol, without spaces").describe(
      "the token's symbol on chain",
    ),
    holder: address
      .nullable()
      .describe("an account that holds $CLSR, for the transfer check on a fork; null until then"),
  }),
  staking: section({
    tiers: open(z.tuple([tier, tier, tier]), TIERS)
      .nullable()
      .describe("stakes that reach tiers 1 to 3, $CLSR base units; may be null until launched"),
  }),
  fees: section({
    baseFeeBps: whole(0).describe("base fee, bps"),
    rampMaxBps: whole(0).describe("extra fee reached at the halt, bps"),
    launchPeriod: section({
      baseFeeBps: whole(0).describe("base fee during the launch period, bps"),
      endDate: date.describe("the day the normal base fee takes over (D+14)"),
    }),
  }),
  bounties: section({
    close: amount.describe("bounty for the call that settles a day, USDG base units"),
    batch: amount.describe("bounty for the call that settles a day's last market, USDG base units"),
    listing: amount.describe("bounty for the call that lists a day, USDG base units"),
  }),
  pool: section({
    limits: section({
      maxBudgetBps: whole(1).describe("largest budget of one market, bps of the pool's value"),
      maxReservedBps: whole(1).describe("largest sum of reserves, bps of the pool's value"),
      exitFeeBps: whole(0).describe("fee on an instant exit, bps"),
    }),
    seedAmount: funds.describe("USDG the pool-seeding multisig deposits, base units"),
    seedSource: text.describe("where the pool's opening money comes from"),
    bountyFund: funds.describe("USDG the treasury puts behind the bounties, base units"),
  }),
  template: section({
    strikeBps: bpsList.describe("ABOVE strikes, bps from the reference price, rising"),
    edgeBps: bpsList.describe("RANGE edges, bps from the reference price, rising"),
  }),
  assets: z
    .record(z.string().regex(/^[A-Z][A-Z0-9.]{0,11}$/), asset, {
      error: (fault) =>
        fault.code === "invalid_key"
          ? "must be a ticker in capitals"
          : must("must be an object keyed by ticker")(fault),
    })
    .describe(`the listed assets by ticker, as pinned in ${PINNED_FILE}`),
  calendar: section({
    quarters: open(
      z.array(matching(/^20[0-9]{2}Q[1-4]$/, "must be a quarter, such as 2027Q1")),
      QUARTERS,
    ).describe("quarters whose sessions the launch batch sets"),
  }),
  canary: section({
    budgetAbove: amount.describe("canary budget of each ABOVE market, USDG base units"),
    budgetRange: amount.describe("canary budget of the RANGE market, USDG base units"),
  }),
  signoffs: section({
    feeSplit: signed("the fee split", {
      poolBps: whole(0).describe("the pool's part of a fee, bps"),
      treasuryBps: whole(0).describe("the treasury's part, bps"),
      bountyBps: whole(0).describe("the bounty fund's part, bps"),
      builderBps: whole(0).describe("the builder's part, bps"),
    }),
    halt: signed("the halt time, from the replay report", {
      secondsBeforeClose: whole(1).describe("seconds between the halt and the close"),
    }),
    launchValues: signed("the launch volatilities and fee values", {}),
    licence: signed("the licence", {
      spdx: open(z.enum(["MIT", "BUSL-1.1"]), "must be MIT or BUSL-1.1").describe(
        "SPDX name of the licence",
      ),
    }),
    legal: signed("the legal review of the block list", {
      geofenceSource: text.describe("source of the country and network data"),
      geofenceLicence: text.describe("licence of that data"),
    }),
    externalReview: signed("the external review", {
      reportHash: reportHash("the external review report"),
    }),
    replay: signed("the replay on the launch window", {
      reportHash: reportHash("the replay report"),
      windowEnd: date.describe(
        `end of its window, ${REPLAY_ENDS_DAYS_BEFORE_LAUNCH} days before the launch date`,
      ),
    }),
    realWalletTest: signed("the test run with real wallets", {}),
    hostSwitchOver: signed("the rehearsed switch-over of the shared host", {}),
  }),
  service: section({
    host: open(z.literal("shared"), 'must be "shared"').describe("where the services run"),
    hotSpare: text.describe("host of the spare keeper, on separate infrastructure"),
    domains: section({
      site: host.describe("the site's host name"),
      api: host.describe("the API's host name"),
      mcp: host.describe("the MCP server's host name"),
    }),
    rpcProviders: section({
      primary: text.describe("provider of the archive RPC"),
      secondary: text.describe("the second RPC provider"),
    }),
    walletConnectProjectIdEnv: env.describe("variable that holds the WalletConnect project id"),
    alerts: section({
      criticalWebhookEnv: env.describe("variable that holds the webhook for critical alerts"),
      warnWebhookEnv: env.describe("variable that holds the webhook for warnings"),
      onCall: text.describe("the on-call channel behind the critical webhook"),
      uptimeProvider: text.describe("the service that watches the public endpoints"),
    }),
    backupTarget: text.describe("the off-host store for encrypted backups"),
    relayer: section({
      perAccountDay: whole(1).describe("relayed trades per account and day"),
      dailyMax: whole(1).describe("relayed trades per day"),
      maxGas: whole(21_000).describe("gas limit of one relayed trade"),
      dailyGasWei: amount.describe("most ETH the relayer spends in a day, wei"),
      fundingWei: funds.describe("ETH the relayer starts with, wei"),
    }),
    keeper: section({
      fundingWei: funds.describe("ETH the keeper starts with, wei"),
      spareFundingWei: funds.describe("ETH the spare keeper starts with, wei"),
    }),
  }),
  launchDate: date.describe("launch day D, a full trading day"),
}).superRefine(
  (manifest, ctx) => {
    for (const [path, value] of leaves(manifest)) {
      const reason = typeof value === "string" ? secretIn(value) : null;
      if (reason) ctx.addIssue({ code: "custom", path, message: reason });
    }
  },
  { when: () => true }, // also next to other faults: a secret is named whatever else is wrong
);

export type LaunchManifest = z.infer<typeof manifestSchema>;
/** T without its placeholders. */
export type Complete<T> = T extends Placeholder
  ? never
  : T extends object
    ? { [K in keyof T]: Complete<T[K]> }
    : T;

type Path = (string | number)[];
/** Every value of a JSON tree that is not an object or a list, with its path. */
function leaves(value: unknown, path: Path = []): [Path, unknown][] {
  if (typeof value !== "object" || value === null) return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => leaves(v, [...path, i]));
  return Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k]));
}

/** A key as it may be printed: one that looks like a secret is hidden. */
const shown = (key: PropertyKey): string => (secretIn(String(key)) ? "(hidden)" : String(key));
const itemOf = (path: readonly PropertyKey[]): string =>
  path.reduce<string>(
    (at, key) =>
      typeof key === "number" ? `${at}[${key}]` : at ? `${at}.${shown(key)}` : shown(key),
    "",
  ) || "manifest";

function faultLines(error: z.ZodError): string[] {
  const lines = error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys"
      ? issue.keys.map((k) => `${itemOf(issue.path)}: unknown key ${shown(k)}`)
      : `${itemOf(issue.path)}: ${issue.message}`,
  );
  return [...new Set(lines)];
}

/** Checks the shape of a manifest. Throws with every fault at once; an error never repeats a value. */
export function parseManifest(json: unknown): LaunchManifest {
  const parsed = manifestSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw new Error(`the launch manifest has faults:\n  ${faultLines(parsed.error).join("\n  ")}`);
}

/** Reads a manifest file and checks its shape. */
export function loadManifest(path: string): LaunchManifest {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    throw new Error(`cannot read the launch manifest ${path}: ${code ?? "unknown error"}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    // The parser's own message quotes the text around the fault, which may be a secret.
    throw new Error("the launch manifest is not valid JSON");
  }
  return parseManifest(json);
}

const jsonSchema = () => z.toJSONSchema(manifestSchema, { target: "draft-07" });
export const schemaText = (): string => `${JSON.stringify(jsonSchema(), null, 2)}\n`;

type SchemaNode = {
  description?: string;
  properties?: Record<string, SchemaNode>;
  additionalProperties?: SchemaNode | boolean;
  items?: SchemaNode | SchemaNode[];
  anyOf?: SchemaNode[];
};
/** What the field at `path` is, in the words of its description; an element of a list takes the list's. */
function describePath(path: Path, root: SchemaNode): string {
  let nodes = [root];
  let words = "";
  for (const key of path) {
    nodes = nodes
      .flatMap((n) => [n, ...(n.anyOf ?? [])])
      .flatMap((n) => {
        if (typeof key === "number") return (Array.isArray(n.items) ? n.items[key] : n.items) ?? [];
        const rest = typeof n.additionalProperties === "object" ? n.additionalProperties : [];
        return n.properties?.[key] ?? rest;
      });
    words = nodes.find((n) => n.description)?.description ?? words;
  }
  return words;
}

// ------------------------------------------------------------------------------------------------------- problems

export type Problem = {
  /** Where in the manifest, such as `multisigs.owner.owners[1]`. */
  item: string;
  what: string;
  /** Who supplies the right value: the team, or this repository (its pinned files, tables and code). */
  owner: "team" | "tooling";
  /** Set when the canary launch may go ahead without it: it is needed before the budgets are raised. */
  later?: true;
};

/** Collects problems. Every helper skips placeholders: they are listed on their own. */
function collector() {
  const problems: Problem[] = [];
  const add = (owner: Problem["owner"]) => (item: string, what: string) => {
    problems.push({ item, what, owner });
  };
  const team = add("team");
  const tooling = add("tooling");
  const atMost = (item: string, value: number | string, cap: number | bigint) => {
    if (!isPlaceholder(value) && BigInt(value) > BigInt(cap))
      team(item, `${value} is above the contract's cap of ${cap}`);
  };
  const within = (item: string, value: number | Placeholder, least: number, most: number) => {
    if (!isPlaceholder(value) && (value < least || value > most))
      team(item, `${value} is outside the contract's bounds, ${least} to ${most}`);
  };
  const opensMarkets = (item: string, budget: string) => {
    if (!isPlaceholder(budget) && BigInt(budget) < MIN_BUDGET)
      team(item, `${budget} is too small: under ${MIN_BUDGET} the factory may skip markets`);
  };
  return { problems, team, tooling, atMost, within, opensMarkets };
}
type Collector = ReturnType<typeof collector>;

const same = (a: string | null, b: string | null): boolean =>
  a !== null &&
  b !== null &&
  !isPlaceholder(a) &&
  !isPlaceholder(b) &&
  a.toLowerCase() === b.toLowerCase();
/** The entries of a list that are not placeholders. */
const filled = <T>(list: readonly T[] | Placeholder): Exclude<T, Placeholder>[] =>
  isPlaceholder(list)
    ? []
    : (list as readonly T[]).filter((v): v is Exclude<T, Placeholder> => !isPlaceholder(v));

function checkMultisigs({ multisigs }: LaunchManifest, { team }: Collector) {
  for (const [role, { owners, threshold }] of Object.entries(multisigs)) {
    const signers = filled(owners).map((a) => a.toLowerCase());
    if (new Set(signers).size < signers.length)
      team(`multisigs.${role}.owners`, "lists a signer twice");
    if (!isPlaceholder(owners) && !isPlaceholder(threshold) && threshold > owners.length)
      team(
        `multisigs.${role}.threshold`,
        `asks for ${threshold} signatures from ${owners.length} signers`,
      );
  }
  const { owner, guardian } = multisigs;
  if (same(owner.address, guardian.address))
    team("multisigs.guardian.address", "is the owner multisig's address");
  const ownerSigners = filled(owner.owners);
  const shared = filled(guardian.owners).filter((g) => ownerSigners.some((o) => same(g, o)));
  if (shared.length)
    team(
      "multisigs.guardian.owners",
      `shares a signer with the owner multisig: ${shared.join(", ")}`,
    );
}

function checkTimelock({ timelock: { delaySeconds } }: LaunchManifest, { team }: Collector) {
  if (!isPlaceholder(delaySeconds) && delaySeconds < MIN_TIMELOCK_DELAY)
    team("timelock.delaySeconds", `must be ${MIN_TIMELOCK_DELAY} (48 hours) or more`);
}

/** $CLSR may be missing: mainnet can launch before the token does. */
function checkStaking({ deployer, clsr, staking: { tiers } }: LaunchManifest, { team }: Collector) {
  if (same(clsr.stakingDeployer, deployer))
    team("clsr.stakingDeployer", "must differ from the deployer");
  if ((clsr.token === null) !== (clsr.holder === null))
    team(
      clsr.token === null ? "clsr.token" : "clsr.holder",
      "clsr.token and clsr.holder are set together, or both null while $CLSR is not launched",
    );
  if (tiers === null) {
    if (clsr.token !== null) team("staking.tiers", "must be set once clsr.token is");
    return;
  }
  const steps = filled(tiers).map((t) => BigInt(t));
  if (steps.some((t, i) => t <= (steps[i - 1] ?? 0n)))
    team("staking.tiers", "must rise strictly, with the lowest above zero");
}

function checkFees({ fees, launchDate }: LaunchManifest, { team, atMost }: Collector) {
  atMost("fees.baseFeeBps", fees.baseFeeBps, CORE.MAX_BASE_FEE_BPS);
  atMost("fees.rampMaxBps", fees.rampMaxBps, CORE.MAX_RAMP_BPS);
  atMost("fees.launchPeriod.baseFeeBps", fees.launchPeriod.baseFeeBps, CORE.MAX_BASE_FEE_BPS);
  const { endDate } = fees.launchPeriod;
  if (!isPlaceholder(launchDate) && !isPlaceholder(endDate) && endDate <= launchDate)
    team("fees.launchPeriod.endDate", `must be after the launch date, ${launchDate}`);
}

function checkBountiesAndPool({ bounties, pool }: LaunchManifest, { atMost }: Collector) {
  atMost("bounties.close", bounties.close, ORACLE.MAX_BOUNTY);
  atMost("bounties.batch", bounties.batch, ORACLE.MAX_BOUNTY);
  atMost("bounties.listing", bounties.listing, FACTORY.MAX_LISTING_BOUNTY);
  const { maxBudgetBps, maxReservedBps, exitFeeBps } = pool.limits;
  atMost("pool.limits.maxBudgetBps", maxBudgetBps, POOL.MAX_BUDGET_BPS_CAP);
  atMost("pool.limits.maxReservedBps", maxReservedBps, POOL.MAX_RESERVED_BPS_CAP);
  atMost("pool.limits.exitFeeBps", exitFeeBps, POOL.EXIT_FEE_BPS_CAP);
}

/**
 * HousePool.allocate: a market's budget stays within maxBudgetBps of the pool's value, and the sum of the open ones within
 * maxReservedBps. The factory skips a market that the pool refuses, so a seed that is too small lists only part of a day.
 */
function checkSeed({ pool, template, assets, canary }: LaunchManifest, { problems }: Collector) {
  const { seedAmount, limits } = pool;
  const { maxBudgetBps, maxReservedBps } = limits;
  const { strikeBps, edgeBps } = template;
  if (isPlaceholder(seedAmount) || isPlaceholder(maxBudgetBps) || isPlaceholder(maxReservedBps))
    return;
  if (isPlaceholder(strikeBps) || isPlaceholder(edgeBps)) return;
  /** The pool value at which `budget` is `bps` of it, rounded up. */
  const valueFor = (budget: bigint, bps: number) =>
    (budget * BigInt(POOL.BPS) + BigInt(bps) - 1n) / BigInt(bps);
  /** What the seed falls short of when each token of a day gets one of `budgets`; null when it is enough. */
  const shortfall = (budgets: readonly LaunchManifest["canary"][]): string | null => {
    const day = budgets.flatMap((b) => [
      ...strikeBps.map(() => b.budgetAbove),
      ...(edgeBps.length ? [b.budgetRange] : []),
    ]);
    if (day.some(isPlaceholder)) return null;
    let largest = 0n;
    let sum = 0n;
    for (const budget of day.map((b) => BigInt(b))) {
      if (budget > largest) largest = budget;
      sum += budget;
    }
    const forOne = valueFor(largest, maxBudgetBps);
    const forDay = valueFor(sum, maxReservedBps);
    if (BigInt(seedAmount) >= forOne && BigInt(seedAmount) >= forDay) return null;
    return (
      `the largest market needs a seed of ${forOne} (less with a higher pool.limits.maxBudgetBps, ` +
      `at most ${POOL.MAX_BUDGET_BPS_CAP}), and a full day of ${day.length} markets needs ${forDay} ` +
      `(less with fewer launch tokens, or a higher pool.limits.maxReservedBps, at most ${POOL.MAX_RESERVED_BPS_CAP})`
    );
  };
  const tokens = Object.values(assets);
  const problem = { item: "pool.seedAmount", owner: "team" } as const;
  const forCanary = shortfall(tokens.map(() => canary));
  if (forCanary)
    problems.push({ ...problem, what: `too small for the canary budgets: ${forCanary}` });
  const forLaunch = shortfall(tokens);
  if (forLaunch)
    problems.push({
      ...problem,
      what: `needed before the budgets are raised: ${forLaunch}`,
      later: true,
    });
}

/** MarketFactory._setTemplate and _checkBps; StrikeMath asks for the same lower bound. */
function checkTemplate({ template: { strikeBps, edgeBps } }: LaunchManifest, { team }: Collector) {
  const list = (item: string, entries: typeof strikeBps, most: number) => {
    const bps = filled(entries);
    if (!isPlaceholder(entries) && entries.length > most)
      team(item, `has ${entries.length} entries; the factory takes at most ${most}`);
    if (bps.some((b) => Math.abs(b) >= TEMPLATE_BPS_LIMIT))
      team(
        item,
        `must lie between -${TEMPLATE_BPS_LIMIT} and ${TEMPLATE_BPS_LIMIT}, both excluded`,
      );
    if (bps.some((b, i) => b <= (bps[i - 1] ?? Number.NEGATIVE_INFINITY)))
      team(item, "must rise strictly");
  };
  if (strikeBps.length === 0 && edgeBps.length === 0)
    team("template", "needs at least one strike or edge");
  list("template.strikeBps", strikeBps, FACTORY.MAX_STRIKES);
  list("template.edgeBps", edgeBps, FACTORY.MAX_EDGES);
}

function checkAssets({ assets }: LaunchManifest, collect: Collector) {
  const { team, tooling, within, opensMarkets } = collect;
  if (Object.keys(assets).length === 0) team("assets", "needs at least one asset");
  for (const [ticker, a] of Object.entries(assets)) {
    const at = `assets.${ticker}`;
    const pinned = PINNED[ticker];
    const differs = (key: string, value: string | number) =>
      tooling(`${at}.${key}`, `differs from ${PINNED_FILE}, which has ${value}`);
    if (!pinned) tooling(at, `is not in ${PINNED_FILE}`);
    else {
      if (!isPlaceholder(a.token) && !same(a.token, pinned.token)) differs("token", pinned.token);
      if (!isPlaceholder(a.clFeed) && !same(a.clFeed, pinned.clFeed))
        differs("clFeed", pinned.clFeed);
      if (!isPlaceholder(a.tickPrice8) && a.tickPrice8 !== pinnedAssets.tickPrice8)
        differs("tickPrice8", pinnedAssets.tickPrice8);
    }
    within(`${at}.tieBandBps`, a.tieBandBps, CORE.MIN_TIE_BAND_BPS, CORE.MAX_TIE_BAND_BPS);
    within(`${at}.volBps`, a.volBps, CORE.MIN_VOL_BPS, CORE.MAX_VOL_BPS);
    opensMarkets(`${at}.budgetAbove`, a.budgetAbove);
    opensMarkets(`${at}.budgetRange`, a.budgetRange);
  }
}

function checkCanary({ canary, assets }: LaunchManifest, { team, opensMarkets }: Collector) {
  for (const side of ["budgetAbove", "budgetRange"] as const) {
    const budget = canary[side];
    opensMarkets(`canary.${side}`, budget);
    if (isPlaceholder(budget)) continue;
    const lower = Object.entries(assets)
      .filter(([, a]) => !isPlaceholder(a[side]) && BigInt(budget) > BigInt(a[side]))
      .map(([ticker]) => ticker);
    if (lower.length)
      team(`canary.${side}`, `${budget} is above the launch budget of ${lower.join(", ")}`);
  }
}

/** The code's constants are compared with what the team signed; the deploy never sets them (M8 spec D22). */
function checkSignoffs({ signoffs, launchDate }: LaunchManifest, { team, tooling }: Collector) {
  const { feeSplit, halt, replay } = signoffs;
  const treasury = ROUTER.TREASURY_BPS;
  const bounty = ROUTER.BOUNTY_BPS;
  const builder = ROUTER.BUILDER_BPS;
  const pool = ROUTER.BPS - treasury - bounty - builder;
  const parts: [number | Placeholder, number][] = [
    [feeSplit.poolBps, pool],
    [feeSplit.treasuryBps, treasury],
    [feeSplit.bountyBps, bounty],
    [feeSplit.builderBps, builder],
  ];
  if (parts.some(([signedOff, inCode]) => !isPlaceholder(signedOff) && signedOff !== inCode))
    tooling(
      "signoffs.feeSplit",
      `differs from the code, in bps: ${pool} to the pool, ${treasury} to the treasury, ${bounty} to bounties, ${builder} to the builder`,
    );
  const seconds = halt.secondsBeforeClose;
  if (!isPlaceholder(seconds) && seconds !== CORE.HALT_BEFORE_CLOSE)
    tooling(
      "signoffs.halt.secondsBeforeClose",
      `differs from the code, which halts ${CORE.HALT_BEFORE_CLOSE} seconds before the close`,
    );
  if (isPlaceholder(launchDate) || isPlaceholder(replay.windowEnd)) return;
  const days = REPLAY_ENDS_DAYS_BEFORE_LAUNCH;
  const end = calendar.isoOf(calendar.dayIdOf(launchDate) - days);
  if (replay.windowEnd !== end)
    team("signoffs.replay.windowEnd", `must be ${end}, ${days} days before the launch date`);
}

const TABLE = `core's calendar table (${calendar.COVERED_FROM} to ${calendar.COVERED_TO})`;
const inTable = (from: string, to: string): boolean =>
  from >= calendar.COVERED_FROM && to <= calendar.COVERED_TO;
const quarterOf = (iso: string): string =>
  `${iso.slice(0, 4)}Q${Math.ceil(Number(iso.slice(5, 7)) / 3)}`;
/** Opening and last day of a quarter written like 2027Q1. */
function daysOf(quarter: string): [string, string] {
  const year = Number(quarter.slice(0, 4));
  const month = 3 * Number(quarter.slice(5)) - 2;
  const iso = (day: Date) => day.toISOString().slice(0, 10);
  return [iso(new Date(Date.UTC(year, month - 1, 1))), iso(new Date(Date.UTC(year, month + 2, 0)))];
}

function checkCalendar(m: LaunchManifest, { team, tooling }: Collector) {
  const { quarters } = m.calendar;
  if (!isPlaceholder(quarters))
    for (const [i, quarter] of quarters.entries())
      if (!isPlaceholder(quarter) && !inTable(...daysOf(quarter)))
        tooling(`calendar.quarters[${i}]`, `${quarter} is not wholly inside ${TABLE}`);

  const day = m.launchDate;
  if (isPlaceholder(day)) return;
  if (!inTable(day, day)) {
    tooling("launchDate", `${day} is outside ${TABLE}`);
    return;
  }
  const session = calendar.sessionFor(day);
  if (!session) team("launchDate", `${day} is not a trading day`);
  else if (session.early) team("launchDate", `${day} closes early; it must be a full trading day`);
  const undecided = isPlaceholder(quarters) || quarters.some(isPlaceholder);
  if (!undecided && !quarters.includes(quarterOf(day)))
    team("launchDate", `${day} is in ${quarterOf(day)}, which calendar.quarters does not list`);
}

/** Everything that is missing or wrong in a manifest, all at once, in the order of its sections. */
export function manifestProblems(m: LaunchManifest): Problem[] {
  const collect = collector();
  const root = jsonSchema() as SchemaNode;
  for (const [path, value] of leaves(m))
    if (isPlaceholder(value))
      collect.team(itemOf(path), `not filled in: ${describePath(path, root)}`);
  for (const check of [
    checkMultisigs,
    checkTimelock,
    checkStaking,
    checkFees,
    checkBountiesAndPool,
    checkSeed,
    checkTemplate,
    checkAssets,
    checkCanary,
    checkSignoffs,
    checkCalendar,
  ])
    check(m, collect);
  const order = Object.keys(manifestSchema.shape);
  const place = (p: Problem) => order.indexOf(p.item.split(".")[0] ?? "");
  return collect.problems.sort((a, b) => place(a) - place(b));
}

const problemLine = (p: Problem): string => `${p.owner.padEnd(7)}  ${p.item}: ${p.what}`;

/**
 * The manifest without placeholders, for the tools that use its values. Throws while a problem is left; with the canary
 * budgets, one that is only needed before the budgets are raised does not count.
 */
export function completeManifest(
  m: LaunchManifest,
  budgets: "canary" | "launch",
): Complete<LaunchManifest> {
  const problems = manifestProblems(m).filter((p) => budgets === "launch" || !p.later);
  if (problems.length)
    throw new Error(
      `the launch manifest is not complete:\n  ${problems.map(problemLine).join("\n  ")}`,
    );
  return m as Complete<LaunchManifest>;
}

// -------------------------------------------------------------------------------------------------------- command

const USAGE = `usage: bun run launch:manifest --check [path]
         lists what is missing or wrong; without a path it reads the file named by LAUNCH_MANIFEST
       bun run launch:manifest --schema [--write]
         prints the JSON Schema, or writes infra/launch/manifest.schema.json`;

function check(path: string, print: (line: string) => void): number {
  let problems: Problem[];
  try {
    problems = manifestProblems(loadManifest(path));
  } catch (e) {
    print((e as Error).message);
    return 1;
  }
  if (problems.length === 0) {
    print("the launch manifest is complete");
    return 0;
  }
  for (const p of problems) print(problemLine(p));
  const count = problems.length;
  const forTeam = problems.filter((p) => p.owner === "team").length;
  print(
    `${count} problem${count === 1 ? "" : "s"}: ${forTeam} for the team, ${count - forTeam} for the tooling`,
  );
  return 1;
}

/** The command line. The result is the exit code: 0 done, 1 the manifest has faults or problems, 2 wrong usage. */
export function run(
  argv: readonly string[],
  print: (line: string) => void,
  schemaPath = SCHEMA_PATH,
): number {
  const [command, option, ...rest] = argv;
  const path = option ?? process.env.LAUNCH_MANIFEST;
  if (command === "--check" && path && rest.length === 0) return check(path, print);
  if (command === "--schema" && option === undefined) {
    print(schemaText().trimEnd());
    return 0;
  }
  if (command === "--schema" && option === "--write" && rest.length === 0) {
    writeFileSync(schemaPath, schemaText());
    print(`wrote ${schemaPath}`);
    return 0;
  }
  print(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = run(process.argv.slice(2), console.log);
