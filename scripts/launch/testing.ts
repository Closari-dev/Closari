// Launch manifests for tests and dry runs. The complete one is infra/launch/manifest.example.json with each placeholder
// replaced by an obviously synthetic value: nothing in it belongs to a person, a multisig or a server.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { calendar } from "@closari/core";
import pinned from "../../contracts/config/assets.8453.json";
import { type LaunchManifest, parseManifest } from "./manifest.ts";

export const EXAMPLE_PATH = join(import.meta.dir, "../../infra/launch/manifest.example.json");

/** A manifest as plain JSON, for a test to change before it is parsed. */
// biome-ignore lint/suspicious/noExplicitAny: tests write wrong shapes on purpose
export type RawManifest = any;

/** `synthetic(0x11)` is 0x1111…11. */
export const synthetic = (byte: number): string =>
  `0x${byte.toString(16).padStart(2, "0").repeat(20)}`;

const signers = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => synthetic(from + i));

const SIGNED = { by: "Example signer", date: "2027-02-12" };
/** One value per placeholder of the example, under the same keys. */
const FILLED: RawManifest = {
  deployer: synthetic(0x11),
  multisigs: {
    owner: { address: synthetic(0x21), owners: signers(0x31, 5), threshold: 3 },
    guardian: { address: synthetic(0x22), owners: signers(0x41, 4), threshold: 2 },
    treasury: { address: synthetic(0x23), owners: signers(0x51, 3), threshold: 2 },
  },
  timelock: { setupDate: "2027-02-10", finalDelayBy: "2027-03-03" },
  clsr: { stakingDeployer: synthetic(0x12) },
  fees: { launchPeriod: { endDate: "2027-03-03" } },
  calendar: { quarters: ["2027Q1"] },
  signoffs: {
    feeSplit: SIGNED,
    halt: SIGNED,
    launchValues: SIGNED,
    licence: SIGNED,
    legal: { geofenceSource: "Example source", geofenceLicence: "Example licence", ...SIGNED },
    externalReview: SIGNED,
    replay: { reportHash: `sha256:${"b2".repeat(32)}`, windowEnd: "2027-02-10", ...SIGNED },
    realWalletTest: SIGNED,
    hostSwitchOver: SIGNED,
    reducedOperations: SIGNED,
  },
  service: {
    domains: { site: "app.example.org", api: "api.example.org", mcp: "mcp.example.org" },
    rpcProviders: { primary: "Example provider A", secondary: "Example provider B" },
    alerts: { onCall: "Example on-call channel", uptimeProvider: "Example uptime service" },
    backupTarget: "Example off-host store",
  },
  launchDate: "2027-02-17",
};

const merge = (base: RawManifest, over: RawManifest): RawManifest => {
  for (const [k, v] of Object.entries(over))
    base[k] =
      typeof v === "object" && v !== null && !Array.isArray(v) && typeof base[k] === "object"
        ? merge(base[k], v)
        : structuredClone(v);
  return base;
};

export const exampleJson = (): RawManifest => JSON.parse(readFileSync(EXAMPLE_PATH, "utf8"));

/** A complete manifest as JSON, with no $CLSR yet (a valid launch order, M8 spec §8.1). */
export const completeJson = (): RawManifest => merge(exampleJson(), FILLED);

/** A manifest's entry for a pinned stock, with the values of the example. */
export function stockEntry(ticker: string): RawManifest {
  const { NVDA } = exampleJson().assets;
  const of = (x: object) => (x as Record<string, unknown>)[ticker];
  const own = { volBps: of(pinned.volBps), tickPrice8: of(pinned.tickPrice8) };
  const asset = of(pinned.assets);
  if (!asset || !own.volBps || !own.tickPrice8)
    throw new Error(`contracts/config/assets.8453.json has not everything of ${ticker}`);
  return { ...NVDA, ...asset, ...own };
}

/**
 * The larger plan that a growing pool can come to: 5,000 USDC, three stocks, two strikes and three buckets a stock, 140 USDC a
 * market and 250 later. The tools read the sizes from the manifest and the chain, so everything has to work with both plans.
 */
export function larger(raw: RawManifest): RawManifest {
  raw.assets = Object.fromEntries(["NVDA", "TSLA", "PLTR"].map((t) => [t, stockEntry(t)]));
  raw.template = { strikeBps: [-150, 150], edgeBps: [-150, 150] };
  raw.canary = { budgetAbove: "140000000", budgetRange: "140000000" };
  for (const asset of Object.values(raw.assets) as RawManifest[])
    Object.assign(asset, { budgetAbove: "250000000", budgetRange: "250000000" });
  Object.assign(raw.pool, {
    openingAmount: "5000000000",
    depositCap: "5000000000000",
    bountyFund: "300000000",
  });
  raw.pool.limits.maxReservedBps = 5_000;
  raw.bounties = { close: "2000000", batch: "1000000", listing: "1000000" };
  return raw;
}

/** A manifest with every date moved to the launch day `iso`: set up on the day before, as for a launch on a Monday. */
export function movedTo(raw: RawManifest, iso: string): RawManifest {
  const day = calendar.dayIdOf(iso);
  const setup = calendar.isoOf(day - 1);
  const later = calendar.isoOf(day + 14);
  const [year, quarter] = [Number(setup.slice(0, 4)), Math.ceil(Number(setup.slice(5, 7)) / 3)];
  const next = quarter === 4 ? `${year + 1}Q1` : `${year}Q${quarter + 1}`;
  const full = calendar
    .sessionsBetween(calendar.isoOf(day - 21), calendar.isoOf(day - 7))
    .filter((s) => !s.early);
  raw.launchDate = iso;
  Object.assign(raw.timelock, { setupDate: setup, finalDelayBy: later });
  raw.fees.launchPeriod.endDate = later;
  raw.calendar.quarters = [`${year}Q${quarter}`, next];
  for (const signoff of Object.values(raw.signoffs) as RawManifest[]) signoff.date = setup;
  raw.signoffs.replay.windowEnd = full.at(-1)?.iso;
  return raw;
}

/** The complete manifest, parsed; `change` edits its JSON before the parse. */
export function syntheticManifest(change: (raw: RawManifest) => void = () => {}): LaunchManifest {
  const raw = completeJson();
  change(raw);
  return parseManifest(raw);
}
