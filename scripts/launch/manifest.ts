// The launch manifest (M8 spec §8.1): every value that a mainnet deploy and launch take from the team, in one JSON file
// kept outside this repository. This module defines its shape, reads it, and lists what is missing or wrong.
// infra/launch/manifest.schema.json is generated from the zod schema below.
//
// A fault of shape (an unknown key, a wrong type, a malformed address, a secret) fails the parse. A value still marked
// REPLACE, or one that breaks a rule of the contracts or of the launch, is a problem: manifestProblems lists them all.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { calendar, lmsr } from "@closari/core";
import { type Address, formatUnits, isAddress } from "viem";
import { z } from "zod";
import pinnedAssets from "../../contracts/config/assets.8453.json";
import { CAPS } from "./caps.ts";
import { CHAIN_ID, CHAIN_NAME, oldManifestProblem } from "./chain.ts";
import {
  type Budgets,
  dayBudgets,
  LEAST_STEPS,
  type Limits,
  largest,
  leastBudgets,
  MIN_BUDGET,
  poolCarries,
  poolNeeded,
  type Template,
  usdc,
} from "./pool.ts";
import { secretIn } from "./secrets.ts";
import { sha256Of } from "./sha256.ts";
import { say } from "./terminal.ts";

const {
  "lib/Constants.sol": CORE,
  "MarketFactory.sol": FACTORY,
  "SettlementOracle.sol": ORACLE,
  "HousePool.sol": POOL,
  "FeeRouter.sol": ROUTER,
} = CAPS;

export const SCHEMA_PATH = join(import.meta.dir, "../../infra/launch/manifest.schema.json");
const PINNED_FILE = "contracts/config/assets.8453.json";
const PINNED: Readonly<Record<string, { token: string; clFeed: string }>> = pinnedAssets.assets;
/** The strike step of each stock. A stock without one is a fault, never a default. */
const STEPS: Readonly<Record<string, number>> = pinnedAssets.tickPrice8;

/** The timelock starts with no delay; the setup batch ends by setting the launch delay, and one later call the final one. */
const MIN_LAUNCH_DELAY = 3_600;
const MIN_TIMELOCK_DELAY = 172_800;
const MAX_TIMELOCK_DELAY = 30 * 86_400;
const FINAL_DELAY_MAX_DAYS = 21;
const REPLAY_ENDS_DAYS_BEFORE_LAUNCH = 7;
/** The full fee and the final delay come so many days after the launch: the site and the README say "two weeks". */
export const LAUNCH_PERIOD_DAYS = 14;
/** One $CLSR. A lower tier is taken for an amount in whole tokens. */
const MIN_TIER = 10n ** 18n;
/** 10,000,000 USDC. More is taken for an amount in the wrong unit. */
const MAX_POOL_AMOUNT = 10_000_000_000_000n;
const AT_LEAST_PRICE = `at a price of ${LEAST_STEPS} strike steps, 50 USD with a step of 0.50`;
/** Half a strike step, and the price of a template entry at the lowest reference price; both in steps times 20,000, to be whole. */
const HALF_TICK = 10_000n;
const priceAt = (bps: number): bigint => 2n * LEAST_STEPS * BigInt(10_000 + bps);
/** Every value a template entry may take lies strictly between minus this and this (MarketFactory._checkBps). */
const TEMPLATE_BPS_LIMIT = 10_000;
/**
 * The largest budget with which the factory opens every market. A market has two outcomes or more, so its lowest opening
 * price is 50% at most; a market whose b is above B_MAX is skipped as well.
 */
export const MAX_BUDGET = BigInt(lmsr.Dec.ln(2).mul(CORE.B_MAX.toString()).floor().toFixed(0));

/** The words with which the team accepts a launch without an external review (M9 H8). */
export const NO_REVIEW = "launch without an external review";
/** And for what the operation can lack at the launch. The manifest says it with null, and somebody accepts it by name. */
export const NO_SPARE = "launch without a spare keeper";
export const NO_BACKUP = "launch without an off-host backup";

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
  'must be a whole number of base units in quotes, such as "2000000" for 2 USDC',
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
const env = matching(
  /^[A-Z][A-Z0-9_]{1,62}$/,
  "must be the name of an environment variable, such as RPC_8453, never its value",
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
    address: address.describe(`the ${role} multisig on chain 8453`),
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
  token: address.describe("Coinbase's token of the stock, as in its public list; never a view"),
  clFeed: address.describe("its Chainlink proxy on chain 8453"),
  tickPrice8: whole(1).describe("strike rounding step, price with 8 decimals"),
  tieBandBps: whole(0).describe("tie band around the Chainlink price at the bell, bps"),
  volBps: whole(0).describe("daily volatility behind the opening prices, bps"),
  budgetAbove: amount.describe("launch budget of each ABOVE market, USDC base units"),
  budgetRange: amount.describe("launch budget of the RANGE market, USDC base units"),
});

export const manifestSchema = section({
  $schema: text.optional().describe("the JSON Schema file, for editors"),
  chain: section({
    id: open(z.literal(CHAIN_ID), `must be ${CHAIN_ID}, which is ${CHAIN_NAME}`).describe(
      "the chain to launch on: Base",
    ),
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
  }),
  timelock: section({
    launchDelaySeconds: whole(0).describe(
      `timelock delay from the setup batch until the final one, ${MIN_LAUNCH_DELAY} to ${MIN_TIMELOCK_DELAY} seconds`,
    ),
    delaySeconds: whole(0).describe(
      `final timelock delay, once the launch is stable, ${MIN_TIMELOCK_DELAY} to ${MAX_TIMELOCK_DELAY} seconds`,
    ),
    setupDate: date.describe("day of the setup batch, after which the team funds the pool"),
    finalDelayBy: date.describe(
      `latest day for the final delay: ${LAUNCH_PERIOD_DAYS} days after the launch, and no more than ${FINAL_DELAY_MAX_DAYS} after the setup`,
    ),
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
    close: amount.describe("bounty for the call that settles a day, USDC base units"),
    batch: amount.describe("bounty for the call that settles a day's last market, USDC base units"),
    listing: amount.describe("bounty for the call that lists a day, USDC base units"),
  }),
  pool: section({
    limits: section({
      maxBudgetBps: whole(1).describe("largest budget of one market, bps of the pool's value"),
      maxReservedBps: whole(1).describe("largest sum of reserves, bps of the pool's value"),
      exitFeeBps: whole(0).describe("fee on an instant exit, bps"),
    }),
    depositor: address
      .optional()
      .describe(
        "the account that can always deposit in the pool, one of the multisigs; the treasury if left out",
      ),
    openingAmount: funds.describe(
      "USDC the team puts in the pool before listing starts, base units",
    ),
    depositCap: amount.describe(
      "everybody can deposit while the pool is worth this much at most, the team's part included, USDC base units; 0 when only the team can",
    ),
    bountyFund: funds.describe("USDC the treasury puts behind the bounties, base units"),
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
    budgetAbove: amount.describe("budget of each ABOVE market on the launch day, USDC base units"),
    budgetRange: amount.describe("budget of the RANGE market on the launch day, USDC base units"),
  }),
  signoffs: section({
    feeSplit: signed("the fee split", {
      poolBps: whole(0).describe("the pool's part of a fee, bps"),
      treasuryBps: whole(0).describe("the treasury's part, bps"),
      bountyBps: whole(0).describe("the bounty fund's part, bps"),
      builderBps: whole(0).describe("the builder's part, bps"),
    }),
    halt: signed("the halt time", {
      at: open(z.literal("open"), 'must be "open": trading ends when the session opens').describe(
        "when trading in a day's markets ends",
      ),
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
    externalReview: signed("the external review, or accepted a launch without one", {
      reportHash: reportHash("the external review report").optional(),
      accepted: open(z.literal(NO_REVIEW), `must be "${NO_REVIEW}"`)
        .optional()
        .describe("in place of a report: the team accepts a launch without one"),
    }),
    replay: signed("the replay on the launch window", {
      reportHash: reportHash("the replay report"),
      windowEnd: date.describe(
        `end of its window, the newest full trading day ${REPLAY_ENDS_DAYS_BEFORE_LAUNCH} days or more before the launch date`,
      ),
    }),
    realWalletTest: signed("the test run with real wallets", {}),
    hostSwitchOver: signed("the rehearsed switch-over of the shared host", {}),
    reducedOperations: signed("a launch without a spare keeper or an off-host backup", {
      spareKeeper: open(z.literal(NO_SPARE), `must be "${NO_SPARE}"`)
        .optional()
        .describe("goes with service.hotSpare: null and service.keeper.spareFundingWei: null"),
      backup: open(z.literal(NO_BACKUP), `must be "${NO_BACKUP}"`)
        .optional()
        .describe("goes with service.backupTarget: null"),
    })
      .optional()
      .describe("only when something is missing at the launch"),
  }),
  service: section({
    host: open(z.literal("shared"), 'must be "shared"').describe("where the services run"),
    hotSpare: text
      .nullable()
      .describe("host of the spare keeper, on separate infrastructure; null when there is none"),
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
    backupTarget: text
      .nullable()
      .describe("the off-host store for encrypted backups; null when there is none"),
    relayer: section({
      perAccountDay: whole(1).describe("relayed trades per account and day"),
      dailyMax: whole(1).describe("relayed trades per day"),
      maxGas: whole(21_000).describe("gas limit of one relayed trade"),
      dailyGasWei: amount.describe("most ETH the relayer spends in a day, wei"),
      fundingWei: funds.describe("ETH the relayer starts with, wei"),
    }),
    keeper: section({
      fundingWei: funds.describe("ETH the keeper starts with, wei"),
      spareFundingWei: funds
        .nullable()
        .describe("ETH the spare keeper starts with, wei; null without a spare keeper"),
    }),
  }),
  launchDate: date.describe("launch day D, a full trading day"),
}).superRefine(
  (manifest, ctx) => {
    for (const [path, value] of leaves(manifest)) {
      const reason = typeof value === "string" ? secretIn(value, String(path.at(-1))) : null;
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

const faulty = (lines: string[]) =>
  new Error(`the launch manifest has faults:\n  ${lines.join("\n  ")}`);

/** Checks the shape of a manifest. Throws with every fault at once; an error never repeats a value. */
export function parseManifest(json: unknown): LaunchManifest {
  const old = oldManifestProblem(json);
  if (old) throw new Error(old);
  const parsed = manifestSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  throw faulty(faultLines(parsed.error));
}

/** The paths of the keys that an object of this JSON text holds twice. JSON.parse keeps the last one and hides the others. */
function repeatedKeys(text: string): Path[] {
  const found: Path[] = [];
  /** The open objects and lists, each with the key or the index it is at. */
  const around: { at: string | number; seen: Set<string> }[] = [];
  for (const [token, colon] of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\],]/g)) {
    const inside = around.at(-1);
    if (token === "{") around.push({ at: "", seen: new Set() });
    else if (token === "[") around.push({ at: 0, seen: new Set() });
    else if (token === "}" || token === "]") around.pop();
    else if (token === ",") {
      if (typeof inside?.at === "number") inside.at++;
    } else if (colon && inside) {
      const key: string = JSON.parse(token.slice(0, -colon.length));
      inside.at = key;
      if (inside.seen.has(key)) found.push(around.map(({ at }) => at));
      inside.seen.add(key);
    }
  }
  return found;
}

/**
 * Reads a manifest file and checks its shape. The text itself is searched for secrets and for keys given twice, because
 * nothing after JSON.parse sees what it drops.
 */
export function loadManifest(path: string): LaunchManifest {
  let content: string;
  try {
    content = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    throw new Error(`cannot read the launch manifest ${path}: ${code ?? "unknown error"}`);
  }
  const secret = secretIn(content);
  const faults = secret ? [`manifest: ${secret}`] : [];
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    // The parser's own message quotes the text around the fault, which may be a secret.
    throw faulty([...faults, "manifest: is not valid JSON"]);
  }
  // Before every other fault: a manifest for the old chain is not to be repaired.
  const old = secret ? null : oldManifestProblem(json);
  if (old) throw new Error(old);
  for (const key of repeatedKeys(content)) faults.push(`${itemOf(key)}: is given twice`);
  if (faults.length === 0) return parseManifest(json);
  const { error } = manifestSchema.safeParse(json);
  throw faulty([...new Set([...faults, ...(error ? faultLines(error) : [])])]);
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
  /** Set when the launch day may go ahead without it: it is needed before the budgets are raised. */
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
  /** `stocks` get this budget; `least` is what each of them needs to open its markets of this kind. */
  const opensMarkets = (item: string, budget: string, stocks: Record<string, bigint>) => {
    if (isPlaceholder(budget)) return;
    const short = Object.entries(stocks).filter(([, least]) => BigInt(budget) < least);
    if (short.length) {
      const least = largest(short.map(([, l]) => l));
      team(
        item,
        `${budget} is too small: under ${least} the factory skips markets at some prices, because the tick moves a strike by up ` +
          `to half a step (reckoned ${AT_LEAST_PRICE}), and under 1 USDC a market has hardly any depth. This concerns ` +
          short.map(([t]) => t).join(", "),
      );
    }
    if (BigInt(budget) > MAX_BUDGET)
      team(item, `${budget} is too large: above ${MAX_BUDGET} the factory may skip markets`);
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

function checkVariables({ chain, service }: LaunchManifest, { team }: Collector) {
  const { explorerUrl, explorerApiKeyEnv } = chain.verification;
  const { criticalWebhookEnv, warnWebhookEnv } = service.alerts;
  if (same(chain.rpcEnv, chain.rpcSecondaryEnv))
    team("chain.rpcSecondaryEnv", "must differ from chain.rpcEnv: it is another provider's URL");
  if ((explorerUrl === undefined) !== (explorerApiKeyEnv === undefined))
    team(
      `chain.verification.${explorerUrl === undefined ? "explorerUrl" : "explorerApiKeyEnv"}`,
      "is missing: the explorer's URL and the variable of its key are given together, or neither",
    );
  if (same(criticalWebhookEnv, warnWebhookEnv))
    team(
      "service.alerts.warnWebhookEnv",
      "must differ from service.alerts.criticalWebhookEnv, which pages the on-call",
    );
}

function checkMultisigs({ deployer, clsr, multisigs }: LaunchManifest, { team }: Collector) {
  for (const [role, { address, owners, threshold }] of Object.entries(multisigs)) {
    const signers = filled(owners).map((a) => a.toLowerCase());
    if (same(address, deployer) || same(address, clsr.stakingDeployer))
      team(`multisigs.${role}.address`, "is a deployer's address: one key, retired after its use");
    if (new Set(signers).size < signers.length)
      team(`multisigs.${role}.owners`, "lists a signer twice");
    if (signers.some((s) => same(s, address)))
      team(`multisigs.${role}.owners`, "lists the multisig as its own signer");
    if (signers.some((s) => same(s, deployer)))
      team(`multisigs.${role}.owners`, "lists the deployer, which is retired after the deploy");
    if (signers.some((s) => same(s, clsr.stakingDeployer)))
      team(
        `multisigs.${role}.owners`,
        "lists the staking deployer, which is retired after its use",
      );
    if (!isPlaceholder(threshold) && threshold < 2)
      team(`multisigs.${role}.threshold`, "must be 2 or more: one key alone must not be enough");
    if (!isPlaceholder(owners) && !isPlaceholder(threshold) && threshold > owners.length)
      team(
        `multisigs.${role}.threshold`,
        `asks for ${threshold} signatures from ${owners.length} signers`,
      );
  }
  const { owner, guardian } = multisigs;
  if (same(owner.address, guardian.address))
    team("multisigs.guardian.address", "is the owner multisig's address");
  if (filled(guardian.owners).some((g) => same(g, owner.address)))
    team("multisigs.guardian.owners", "lists the owner multisig as a signer");
  const ownerSigners = filled(owner.owners);
  const shared = filled(guardian.owners).filter((g) => ownerSigners.some((o) => same(g, o)));
  if (shared.length)
    team(
      "multisigs.guardian.owners",
      `shares a signer with the owner multisig: ${shared.join(", ")}`,
    );
}

function checkTimelock({ timelock, launchDate }: LaunchManifest, { team }: Collector) {
  const { launchDelaySeconds, delaySeconds, setupDate, finalDelayBy } = timelock;
  const outside = (seconds: number | Placeholder, least: number, most: number) =>
    !isPlaceholder(seconds) && (seconds < least || seconds > most);
  if (outside(launchDelaySeconds, MIN_LAUNCH_DELAY, MIN_TIMELOCK_DELAY))
    team(
      "timelock.launchDelaySeconds",
      `must be ${MIN_LAUNCH_DELAY} (1 hour) to ${MIN_TIMELOCK_DELAY} (48 hours), in seconds`,
    );
  if (outside(delaySeconds, MIN_TIMELOCK_DELAY, MAX_TIMELOCK_DELAY))
    team(
      "timelock.delaySeconds",
      `must be ${MIN_TIMELOCK_DELAY} (48 hours) to ${MAX_TIMELOCK_DELAY} (30 days), in seconds`,
    );
  if (isPlaceholder(setupDate)) return;
  if (!isPlaceholder(launchDate) && setupDate > launchDate)
    team("timelock.setupDate", `${setupDate} is after the launch date, ${launchDate}`);
  if (isPlaceholder(finalDelayBy)) return;
  // It counts from the setup: the short delay is a risk for deposits, whether or not the launch has come.
  const most = calendar.dayIdOf(setupDate) + FINAL_DELAY_MAX_DAYS;
  const days = calendar.dayIdOf(finalDelayBy);
  if (isPlaceholder(launchDate)) {
    if (days > most)
      team(
        "timelock.finalDelayBy",
        `must be ${FINAL_DELAY_MAX_DAYS} days or less after the setup, ${setupDate}`,
      );
    return;
  }
  const planned = calendar.dayIdOf(launchDate) + LAUNCH_PERIOD_DAYS;
  const [due, why] =
    planned > most
      ? [most, `${FINAL_DELAY_MAX_DAYS} days after the setup, ${setupDate}`]
      : [planned, `${LAUNCH_PERIOD_DAYS} days after the launch date, ${launchDate}`];
  if (days !== due) team("timelock.finalDelayBy", `must be ${calendar.isoOf(due)}, ${why}`);
}

/** $CLSR may be missing: mainnet can launch before the token does. */
function checkStaking(m: LaunchManifest, { team }: Collector) {
  const { deployer, clsr, assets } = m;
  const { tiers } = m.staking;
  const stock = Object.entries(assets).find(([, a]) => same(a.token, clsr.token));
  if (stock) team("clsr.token", `is the ${stock[0]} stock token of this launch`);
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
  if (steps.some((t, i) => t <= (steps[i - 1] ?? -1n))) team("staking.tiers", "must rise strictly");
  if (steps.some((t) => t < MIN_TIER))
    team("staking.tiers", `must each be ${MIN_TIER} (1 $CLSR) or more: they are in base units`);
}

function checkFees({ fees, launchDate }: LaunchManifest, { team, atMost }: Collector) {
  atMost("fees.baseFeeBps", fees.baseFeeBps, CORE.MAX_BASE_FEE_BPS);
  atMost("fees.rampMaxBps", fees.rampMaxBps, CORE.MAX_RAMP_BPS);
  atMost("fees.launchPeriod.baseFeeBps", fees.launchPeriod.baseFeeBps, CORE.MAX_BASE_FEE_BPS);
  const { baseFeeBps, endDate } = fees.launchPeriod;
  if (!isPlaceholder(baseFeeBps) && !isPlaceholder(fees.baseFeeBps) && baseFeeBps > fees.baseFeeBps)
    team(
      "fees.launchPeriod.baseFeeBps",
      `${baseFeeBps} is above the base fee, ${fees.baseFeeBps}, which takes over after it`,
    );
  if (isPlaceholder(launchDate) || isPlaceholder(endDate)) return;
  const due = calendar.isoOf(calendar.dayIdOf(launchDate) + LAUNCH_PERIOD_DAYS);
  if (endDate !== due)
    team(
      "fees.launchPeriod.endDate",
      `must be ${due}, ${LAUNCH_PERIOD_DAYS} days after the launch date, ${launchDate}`,
    );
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

/** The template once it is filled in and in order; null while it has a problem of its own. */
function templateOf({ template: { strikeBps, edgeBps } }: LaunchManifest): Template | null {
  const lists = [strikeBps, edgeBps].map((list) => {
    const bps = filled(list);
    const inOrder = bps.every((b, i) => i === 0 || b > (bps[i - 1] as number));
    const inside = bps.every((b) => Math.abs(b) < TEMPLATE_BPS_LIMIT);
    return !isPlaceholder(list) && bps.length === list.length && inOrder && inside ? bps : null;
  });
  const [strikes, edges] = lists;
  return strikes && edges ? { strikeBps: strikes, edgeBps: edges } : null;
}
const limitsOf = ({ pool: { limits } }: LaunchManifest): Limits | null => {
  const { maxBudgetBps, maxReservedBps } = limits;
  return isPlaceholder(maxBudgetBps) || isPlaceholder(maxReservedBps)
    ? null
    : { maxBudgetBps, maxReservedBps };
};
const budgetsOf = ({ budgetAbove, budgetRange }: LaunchManifest["canary"]): Budgets | null =>
  isPlaceholder(budgetAbove) || isPlaceholder(budgetRange)
    ? null
    : { budgetAbove: BigInt(budgetAbove), budgetRange: BigInt(budgetRange) };
/** What a day needs and can cost when every stock gets its `budgets`; null while a value it depends on is missing. */
function dayOf(m: LaunchManifest, budgets: readonly LaunchManifest["canary"][]) {
  const template = templateOf(m);
  const limits = limitsOf(m);
  const each = budgets.map(budgetsOf);
  if (!template || !limits || !each.every((b): b is Budgets => b !== null)) return null;
  return {
    markets: dayBudgets(template, each).length,
    ...poolNeeded(template, each, limits),
  };
}
const canaryDay = (m: LaunchManifest) =>
  dayOf(
    m,
    Object.values(m.assets).map(() => m.canary),
  );
const launchDay = (m: LaunchManifest) => dayOf(m, Object.values(m.assets));

/**
 * HousePool.allocate: a market's budget stays within maxBudgetBps of the pool's value, and the sum of the open ones within
 * maxReservedBps, or the day cannot be listed. poolNeeded says what that asks of the pool.
 */
function checkPool(m: LaunchManifest, { problems, team }: Collector) {
  const { depositor, depositCap, openingAmount, limits } = m.pool;
  if (depositor && !Object.values(m.multisigs).some(({ address }) => same(address, depositor)))
    team(
      "pool.depositor",
      "is none of the manifest's multisigs. The deploy checks no other account, and a wrong depositor can never be corrected",
    );
  if (!isPlaceholder(depositCap) && BigInt(depositCap) > MAX_POOL_AMOUNT)
    team(
      "pool.depositCap",
      `must be ${MAX_POOL_AMOUNT} (10,000,000 USDC) or less, with 6 decimals`,
    );
  if (isPlaceholder(openingAmount)) return;
  if (!isPlaceholder(depositCap) && depositCap !== "0") {
    if (BigInt(depositCap) <= BigInt(openingAmount))
      team(
        "pool.depositCap",
        `${depositCap} leaves no room: the team's opening amount counts, ${openingAmount}. It must be more than that, or 0 for no deposits but the team's`,
      );
    else if (BigInt(depositCap) % 1_000_000n !== 0n)
      team(
        "pool.depositCap",
        "must be a whole number of USDC: the command that opens deposits names it",
      );
  }
  if (BigInt(openingAmount) > MAX_POOL_AMOUNT)
    team(
      "pool.openingAmount",
      `must be ${MAX_POOL_AMOUNT} (10,000,000 USDC) or less, with 6 decimals`,
    );
  const wayOut = (key: "maxBudgetBps" | "maxReservedBps", cap: number) =>
    Number(limits[key]) < cap ? ` (less with a higher pool.limits.${key}, at most ${cap})` : "";
  const shortfall = (day: ReturnType<typeof dayOf>): string | null => {
    if (!day) return null;
    const { afterWorstDay, forLastStock, markets } = day;
    if (BigInt(openingAmount) >= largest([afterWorstDay, forLastStock])) return null;
    return (
      `a day of ${markets} markets needs a pool of ${usdc(afterWorstDay)}, so that it still fits after a day that cost ` +
      `all it can, and of ${usdc(forLastStock)}, so that trades cannot keep the last stock from being listed` +
      `${wayOut("maxBudgetBps", POOL.MAX_BUDGET_BPS_CAP)}${wayOut("maxReservedBps", POOL.MAX_RESERVED_BPS_CAP)}; ` +
      "fewer stocks, fewer strikes and smaller budgets need less"
    );
  };
  const problem = { item: "pool.openingAmount", owner: "team" } as const;
  const atLaunch = shortfall(canaryDay(m));
  if (atLaunch)
    problems.push({ ...problem, what: `needed at launch, for the canary budgets: ${atLaunch}` });
  const after = shortfall(launchDay(m));
  if (after)
    problems.push({
      ...problem,
      what: `needed before the budgets are raised: ${after}`,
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

/** Each entry of a list with the one before it. Entries that do not rise are named on their own. */
const neighbours = (bps: readonly number[]): [low: number, high: number][] =>
  bps.flatMap((high, i): [number, number][] => {
    const low = bps[i - 1];
    return low === undefined || low >= high ? [] : [[low, high]];
  });
const pairList = (pairs: [number, number][]): string =>
  pairs.map(([low, high]) => `${low} and ${high}`).join(", ");
const roundsToZero = (bps: number | undefined): bps is number =>
  bps !== undefined && bps > -TEMPLATE_BPS_LIMIT && priceAt(bps) < HALF_TICK;

/**
 * StrikeMath.positional: a strike that rounds to zero, or onto the tick of the one before it, opens no market. Two strikes
 * that are a whole tick apart never share one.
 */
function checkStrikes({ template: { strikeBps } }: LaunchManifest, { team }: Collector) {
  if (isPlaceholder(strikeBps)) return;
  const strikes = filled(strikeBps);
  if (strikes.length < strikeBps.length) return;
  const item = "template.strikeBps";
  const [lowest] = strikes;
  if (roundsToZero(lowest))
    team(item, `${lowest} rounds to zero ${AT_LEAST_PRICE}, and its market does not open`);
  const close = neighbours(strikes).filter(
    ([low, high]) => priceAt(high) - priceAt(low) < 2n * HALF_TICK,
  );
  if (close.length)
    team(
      item,
      `${pairList(close)} are too close: ${AT_LEAST_PRICE} they are less than a tick apart, and the factory ` +
        `opens one market instead of two when both round to the same tick`,
    );
}

/**
 * MarketFactory._narrowBucket: a RANGE market with an inner bucket under three tie bands is skipped. The factory measures
 * the edges after it rounds them to the tick, which moves each by half a tick at most, so a bucket may be up to a tick
 * narrower than the template says.
 */
function checkRange({ template: { edgeBps }, assets }: LaunchManifest, { team }: Collector) {
  if (isPlaceholder(edgeBps)) return;
  const edges = filled(edgeBps);
  if (edges.length < edgeBps.length) return;
  const [only] = edges;
  if (edges.length === 1 && roundsToZero(only))
    team("template.edgeBps", `${only} rounds to zero ${AT_LEAST_PRICE}, and no RANGE market opens`);
  const tooClose = (band: number): string =>
    pairList(
      neighbours(edges).filter(([low, high]) => {
        const width = priceAt(high) - priceAt(low) - 2n * HALF_TICK;
        return width * 10_000n < 3n * BigInt(band) * (priceAt(high) - HALF_TICK);
      }),
    );
  const tickers = new Map<string, string[]>();
  for (const [ticker, { tieBandBps: band }] of Object.entries(assets)) {
    // A band outside the contract's bounds is named on its own.
    if (isPlaceholder(band) || band < CORE.MIN_TIE_BAND_BPS || band > CORE.MAX_TIE_BAND_BPS)
      continue;
    const pairs = tooClose(band);
    if (pairs) tickers.set(pairs, [...(tickers.get(pairs) ?? []), ticker]);
  }
  for (const [pairs, of] of tickers)
    team(
      "template.edgeBps",
      `${pairs} are too close for the tie band of ${of.join(", ")}: the factory opens no RANGE market with a ` +
        `bucket under three tie bands, here ${AT_LEAST_PRICE} and with the tick's rounding`,
    );
}

/** The least budgets of each stock, by ticker. A stock whose volatility is missing or out of bounds is left out. */
function leastOf(m: LaunchManifest): Record<string, Budgets> {
  const template = templateOf(m);
  if (!template) return {};
  // MIN_BUDGET opens everything, so the priors are worked out only where a budget is under it.
  const small = (b: LaunchManifest["canary"]) =>
    [b.budgetAbove, b.budgetRange].some((x) => !isPlaceholder(x) && BigInt(x) < MIN_BUDGET);
  return Object.fromEntries(
    Object.entries(m.assets).flatMap(([ticker, a]) => {
      const vol = a.volBps;
      if (isPlaceholder(vol) || vol < CORE.MIN_VOL_BPS || vol > CORE.MAX_VOL_BPS) return [];
      return small(a) || small(m.canary) ? [[ticker, leastBudgets(template, vol)]] : [];
    }),
  );
}
const ofKind = (least: Record<string, Budgets>, side: keyof Budgets): Record<string, bigint> =>
  Object.fromEntries(Object.entries(least).map(([ticker, b]) => [ticker, b[side]]));

function checkAssets(m: LaunchManifest, collect: Collector) {
  const { assets } = m;
  const { team, tooling, within, opensMarkets } = collect;
  const least = leastOf(m);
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
      const step = STEPS[ticker];
      if (step === undefined)
        tooling(`${at}.tickPrice8`, `${PINNED_FILE} has no strike step for it`);
      else if (!isPlaceholder(a.tickPrice8) && a.tickPrice8 !== step) differs("tickPrice8", step);
    }
    within(`${at}.tieBandBps`, a.tieBandBps, CORE.MIN_TIE_BAND_BPS, CORE.MAX_TIE_BAND_BPS);
    within(`${at}.volBps`, a.volBps, CORE.MIN_VOL_BPS, CORE.MAX_VOL_BPS);
    for (const side of ["budgetAbove", "budgetRange"] as const) {
      const own = least[ticker]?.[side];
      opensMarkets(`${at}.${side}`, a[side], own === undefined ? {} : { [ticker]: own });
    }
    oneBudget(at, a, collect);
  }
}

/** With two budgets, a pool between their two limits would list a day without its larger markets. */
function oneBudget(at: string, budgets: LaunchManifest["canary"], { team }: Collector) {
  const both = budgetsOf(budgets);
  if (both && both.budgetAbove !== both.budgetRange)
    team(
      `${at}.budgetRange`,
      `must equal ${at}.budgetAbove, ${both.budgetAbove}: every market of a stock has one budget`,
    );
}

function checkCanary(m: LaunchManifest, collect: Collector) {
  const { team, opensMarkets } = collect;
  const { canary, assets } = m;
  oneBudget("canary", canary, collect);
  const least = leastOf(m);
  for (const side of ["budgetAbove", "budgetRange"] as const) {
    const budget = canary[side];
    opensMarkets(`canary.${side}`, budget, ofKind(least, side));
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
  const { feeSplit, externalReview, replay } = signoffs;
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
  if ((externalReview.reportHash === undefined) === (externalReview.accepted === undefined))
    team(
      "signoffs.externalReview",
      `needs one of the two: reportHash, for a report, or accepted, with the words "${NO_REVIEW}"`,
    );
  if (isPlaceholder(launchDate)) return;
  for (const [what, { date }] of Object.entries(signoffs))
    if (!isPlaceholder(date) && date > launchDate)
      team(`signoffs.${what}.date`, `${date} is after the launch date, ${launchDate}`);
  if (isPlaceholder(replay.windowEnd) || !inTable(launchDate, launchDate)) return;
  const item = "signoffs.replay.windowEnd";
  const days = REPLAY_ENDS_DAYS_BEFORE_LAUNCH;
  // The same day as launchWindowEnd in the replay (M8 spec §6.2).
  const end = sessionUpTo(calendar.dayIdOf(launchDate) - days, (s) => !s.early);
  if (!end) tooling(item, `cannot be checked: the right day is before ${TABLE}`);
  else if (replay.windowEnd !== end.iso)
    team(
      item,
      `must be ${end.iso}, the newest full trading day ${days} days or more before the launch date`,
    );
}

/** What the operation lacks is said twice, by a null and by a named acceptance, and the two have to agree. */
function checkOperations({ signoffs, service }: LaunchManifest, { team }: Collector) {
  const { reducedOperations: accepted } = signoffs;
  const { hotSpare, backupTarget, keeper } = service;
  if ((hotSpare === null) !== (keeper.spareFundingWei === null))
    team(
      "service.keeper.spareFundingWei",
      "and service.hotSpare go together: both have a value, or both are null",
    );
  const agree = (item: string, isMissing: boolean, words: string, key: string, has: boolean) => {
    if (isMissing && !has)
      team(
        item,
        `is null: put it in, or accept it in signoffs.reducedOperations.${key}: "${words}"`,
      );
    if (!isMissing && has)
      team(`signoffs.reducedOperations.${key}`, `says "${words}", and ${item} is not null`);
  };
  const [spare, backup] = [accepted?.spareKeeper, accepted?.backup];
  agree("service.hotSpare", hotSpare === null, NO_SPARE, "spareKeeper", spare !== undefined);
  agree("service.backupTarget", backupTarget === null, NO_BACKUP, "backup", backup !== undefined);
  if (accepted && spare === undefined && backup === undefined)
    team("signoffs.reducedOperations", "accepts nothing: name what is missing, or leave it out");
}

type Notice = { item: string; notice: string };
/** What a person should know and what is no fault. */
export const manifestNotices = (m: LaunchManifest): Notice[] => [
  ...signerNotices(m),
  ...acceptedNotices(m),
];

/** The owner and the guardian may share no signer. The treasury may share some, and then a few keys reach further. */
function signerNotices({ multisigs }: LaunchManifest): Notice[] {
  const { treasury } = multisigs;
  const own = filled(treasury.owners);
  return (["owner", "guardian"] as const).flatMap((role) => {
    const theirs = filled(multisigs[role].owners);
    const shared = own.filter((signer) => theirs.some((other) => same(signer, other)));
    if (shared.length === 0) return [];
    const enough = !isPlaceholder(treasury.threshold) && shared.length >= treasury.threshold;
    const reach = enough ? ". Together they can sign for the treasury, with the pool's money" : "";
    return [
      {
        item: "treasury signers",
        notice: `the treasury shares ${shared.length} signer${shared.length === 1 ? "" : "s"} with the ${role} multisig: ${shared.join(", ")}${reach}`,
      },
    ];
  });
}

/** What the launch goes without, and who has accepted it, once the manifest has nothing against it. */
function acceptedNotices(m: LaunchManifest): Notice[] {
  const { reducedOperations: accepted } = m.signoffs;
  if (!accepted) return [];
  const who = `Accepted by ${isPlaceholder(accepted.by) ? "nobody yet" : accepted.by}, ${isPlaceholder(accepted.date) ? "without a date" : accepted.date}`;
  return [
    ...(accepted.spareKeeper
      ? [
          {
            item: "spare keeper",
            notice: `there is none. If the host fails, somebody has to settle by hand within two hours of the bell, and list the next day. ${who}`,
          },
        ]
      : []),
    ...(accepted.backup
      ? [
          {
            item: "backup",
            notice: `there is none outside the host. If the host is lost, the API keys, their stake links, the trade intents and the relays are lost. ${who}`,
          },
        ]
      : []),
  ];
}

const TABLE = `core's calendar table (${calendar.COVERED_FROM} to ${calendar.COVERED_TO})`;
const inTable = (from: string, to: string): boolean =>
  from >= calendar.COVERED_FROM && to <= calendar.COVERED_TO;
const quarterOf = (iso: string): string =>
  `${iso.slice(0, 4)}Q${Math.ceil(Number(iso.slice(5, 7)) / 3)}`;
/** The newest session that `fits`, on day `dayId` or before; null when the calendar table starts after it. */
function sessionUpTo(
  dayId: number,
  fits: (s: calendar.Session) => boolean,
): calendar.Session | null {
  for (let d = dayId; ; d--) {
    const iso = calendar.isoOf(d);
    if (!inTable(iso, iso)) return null;
    const session = calendar.sessionFor(iso);
    if (session && fits(session)) return session;
  }
}
/** Opening and last day of a quarter written like 2027Q1. */
function daysOf(quarter: string): [string, string] {
  const year = Number(quarter.slice(0, 4));
  const month = 3 * Number(quarter.slice(5)) - 2;
  const iso = (day: Date) => day.toISOString().slice(0, 10);
  return [iso(new Date(Date.UTC(year, month - 1, 1))), iso(new Date(Date.UTC(year, month + 2, 0)))];
}

function checkCalendar(m: LaunchManifest, { team, tooling }: Collector) {
  const { quarters } = m.calendar;
  const { setupDate } = m.timelock;
  /** The days that the setup batch sets in a quarter: none that is over, so the quarter of the setup counts from then on. */
  const needed = (quarter: string): [string, string] => {
    const [from, to] = daysOf(quarter);
    return isPlaceholder(setupDate) || setupDate < from || setupDate > to
      ? [from, to]
      : [setupDate, to];
  };
  if (!isPlaceholder(quarters))
    for (const [i, quarter] of quarters.entries()) {
      if (isPlaceholder(quarter)) continue;
      const [from, to] = needed(quarter);
      if (!inTable(from, to))
        tooling(
          `calendar.quarters[${i}]`,
          `${quarter} is not wholly inside ${TABLE}: ${from} to ${to} is needed`,
        );
    }

  const day = m.launchDate;
  if (isPlaceholder(day)) return;
  if (!inTable(day, day)) {
    tooling("launchDate", `${day} is outside ${TABLE}`);
    return;
  }
  const session = calendar.sessionFor(day);
  if (!session) team("launchDate", `${day} is not a trading day`);
  else if (session.early) team("launchDate", `${day} closes early; it must be a full trading day`);
  if (isPlaceholder(quarters) || quarters.some(isPlaceholder)) return;
  const numbers = quarters.map((q) => 4 * Number(q.slice(0, 4)) + Number(q.slice(5)));
  if (numbers.some((n, i) => i > 0 && n !== (numbers[i - 1] ?? 0) + 1))
    team("calendar.quarters", "must follow each other, oldest to newest, each listed once");
  if (!quarters.includes(quarterOf(day)))
    team("launchDate", `${day} is in ${quarterOf(day)}, which calendar.quarters does not list`);
}

/** The only account that the pool takes deposits from (M9 H4). */
export const depositorOf = (m: Complete<LaunchManifest>): Address =>
  m.pool.depositor ?? m.multisigs.treasury.address;

/** Everything that is missing or wrong in a manifest, all at once, in the order of its sections. */
export function manifestProblems(m: LaunchManifest): Problem[] {
  const collect = collector();
  const root = jsonSchema() as SchemaNode;
  for (const [path, value] of leaves(m))
    if (isPlaceholder(value))
      collect.team(itemOf(path), `not filled in: ${describePath(path, root)}`);
  for (const check of [
    checkVariables,
    checkMultisigs,
    checkTimelock,
    checkStaking,
    checkFees,
    checkBountiesAndPool,
    checkPool,
    checkTemplate,
    checkStrikes,
    checkRange,
    checkAssets,
    checkCanary,
    checkSignoffs,
    checkOperations,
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
         prints every amount, then lists what is missing or wrong; without a path it reads the file named by LAUNCH_MANIFEST
       bun run launch:manifest --schema [--write]
         prints the JSON Schema, or writes infra/launch/manifest.schema.json`;

const UNITS: [fields: RegExp, symbol: string, decimals: number][] = [
  [/^staking\.tiers\[/, "CLSR", 18],
  [/^service\..*Wei$/, "ETH", 18],
  [
    /^bounties\.|^canary\.|^pool\.(openingAmount|depositCap|bountyFund)$|^assets\..*\.budget/,
    "USDC",
    6,
  ],
];
/** An amount in whole units, such as 1,250.5. */
function inUnits(amount: bigint, decimals: number): string {
  const [units = "", fraction] = formatUnits(amount, decimals).split(".");
  return `${units.replace(/\B(?=(\d{3})+$)/g, ",")}${fraction ? `.${fraction}` : ""}`;
}
/** Every amount in whole units next to its field, so that a wrong number of zeros shows. */
function amountLines(m: LaunchManifest): string[] {
  return leaves(m).flatMap(([path, value]) => {
    const item = itemOf(path);
    const [, symbol, decimals] = UNITS.find(([fields]) => fields.test(item)) ?? [];
    if (!decimals || typeof value !== "string" || isPlaceholder(value)) return [];
    return [`  ${item}: ${inUnits(BigInt(value), decimals)} ${symbol}`];
  });
}
/** What the opening amount carries, and what a day can cost the pool. */
function poolLines(m: LaunchManifest): string[] {
  const usdc = (amount: bigint) => `${inUnits(amount, 6)} USDC`;
  const template = templateOf(m);
  const limits = limitsOf(m);
  const pool = m.pool.openingAmount;
  const now = canaryDay(m);
  const after = launchDay(m);
  const lines: string[] = [];
  if (template && limits && !isPlaceholder(pool)) {
    const least = Object.keys(m.assets).length;
    const { budget } = poolCarries(BigInt(pool), { template, limits, vols: {}, least });
    lines.push(
      `A pool of ${usdc(BigInt(pool))} takes budgets of up to ${usdc(budget)} a market with ${least} stock${least === 1 ? "" : "s"}.`,
    );
  }
  if (now) {
    const share = isPlaceholder(pool)
      ? ""
      : `: ${Number((now.cost * 1_000n + BigInt(pool) - 1n) / BigInt(pool)) / 10}% of the opening amount`;
    lines.push(
      `The launch day, ${now.markets} markets at the canary budgets, can cost the pool ${usdc(now.cost)} at most${share}.`,
    );
  }
  if (after) {
    const needed = largest([after.afterWorstDay, after.forLastStock]);
    lines.push(
      `The launch budgets need a pool of ${usdc(needed)}, and a day at them can cost it ${usdc(after.cost)} at most.`,
    );
  }
  return lines;
}

/** What a complete manifest was not checked for, for the person who signs it. */
const LIMITS = [
  "The search for secrets finds common forms, not all of them. It misses a few percent of random keys and every bare key " +
    "under 20 characters. Read the file before you pass it on.",
  `Strikes, RANGE edges and least budgets were checked for prices of ${LEAST_STEPS} strike steps and above, with their rounding: 50 USD with a step of 0.50, 10 USD with 0.10.`,
];

function check(path: string, print: (line: string) => void): number {
  let manifest: LaunchManifest;
  try {
    manifest = loadManifest(path);
  } catch (e) {
    print((e as Error).message);
    return 1;
  }
  print(`manifest       sha256 ${sha256Of(readFileSync(path))}`);
  print("amounts in whole units:");
  for (const line of [...amountLines(manifest), ...poolLines(manifest)]) print(line);
  const all = manifestProblems(manifest);
  const problems = all.filter((p) => !p.later);
  const later = all.filter((p) => p.later);
  for (const { item, notice } of manifestNotices(manifest)) print(`NOTICE ${item}: ${notice}`);
  for (const p of problems) print(problemLine(p));
  if (later.length) print("needed later, not for the launch day:");
  for (const p of later) print(problemLine(p));
  if (problems.length === 0) {
    print(`the launch manifest is complete${later.length ? " for the launch day" : ""}`);
    for (const line of LIMITS) print(line);
    return 0;
  }
  const count = problems.length;
  const forTeam = problems.filter((p) => p.owner === "team").length;
  print(
    `${count} problem${count === 1 ? "" : "s"}: ${forTeam} for the team, ${count - forTeam} for the tooling`,
  );
  return 1;
}

/** The command line. The result is the exit code: 0 done, 1 the manifest has faults or problems for the launch day, 2 wrong usage. */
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

if (import.meta.main) process.exitCode = run(process.argv.slice(2), say);
