// Launch manifests for tests and dry runs. The complete one is infra/launch/manifest.example.json with each placeholder
// replaced by an obviously synthetic value: nothing in it belongs to a person, a multisig or a server.
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
    seed: { address: synthetic(0x24), owners: signers(0x61, 3), threshold: 2 },
  },
  timelock: { finalDelayBy: "2027-03-03" },
  clsr: { stakingDeployer: synthetic(0x12) },
  fees: { launchPeriod: { endDate: "2027-03-03" } },
  pool: {
    seedAmount: "1000000000000",
    seedSource: "Example source of the pool's opening money",
    bountyFund: "5000000000",
  },
  signoffs: {
    feeSplit: SIGNED,
    halt: SIGNED,
    launchValues: SIGNED,
    licence: { spdx: "MIT", ...SIGNED },
    legal: { geofenceSource: "Example source", geofenceLicence: "Example licence", ...SIGNED },
    externalReview: { reportHash: `sha256:${"a1".repeat(32)}`, ...SIGNED },
    replay: { reportHash: `sha256:${"b2".repeat(32)}`, windowEnd: "2027-02-10", ...SIGNED },
    realWalletTest: SIGNED,
    hostSwitchOver: SIGNED,
  },
  service: {
    hotSpare: "Example host on other infrastructure",
    domains: { site: "app.example.org", api: "api.example.org", mcp: "mcp.example.org" },
    rpcProviders: { primary: "Example provider A", secondary: "Example provider B" },
    alerts: { onCall: "Example on-call channel", uptimeProvider: "Example uptime service" },
    backupTarget: "Example off-host store",
    relayer: { fundingWei: "1000000000000000000" },
    keeper: { fundingWei: "500000000000000000", spareFundingWei: "500000000000000000" },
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

/** The complete manifest, parsed; `change` edits its JSON before the parse. */
export function syntheticManifest(change: (raw: RawManifest) => void = () => {}): LaunchManifest {
  const raw = completeJson();
  change(raw);
  return parseManifest(raw);
}
