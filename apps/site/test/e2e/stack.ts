// The smoke's backend: anvil on 18701 (setupChain), the stub API on 18702 and the test network's gateway on 18707,
// the RPC the site is built with. Prints READY; SIGINT or SIGTERM stops all. Started by playwright.config.ts, or by hand: `bun apps/site/test/e2e/stack.ts`.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keyOf } from "@closari/keeper/anvil";
import { getAddress } from "viem";
import { setupChain } from "./chain-setup.ts";
import { startGateway } from "./gateway.ts";
import { startStubApi } from "./stub-api.ts";
import { SMALL } from "./template.ts";

export const ANVIL_PORT = 18701;
export const API_PORT = 18702;
const SITE = join(import.meta.dir, "..", "..");

function envFactory(): string {
  const env = readFileSync(join(SITE, "env", "devnet", ".env.devnet"), "utf8");
  const m = env.match(/^VITE_CLOSARI_FACTORY=(0x[0-9a-fA-F]{40})\s*$/m);
  if (!m?.[1]) throw new Error("VITE_CLOSARI_FACTORY missing from env/devnet/.env.devnet");
  return getAddress(m[1]);
}

let anvil: { stop(): Promise<void> } | null = null;
let api: ReturnType<typeof startStubApi> | null = null;
let gateway: Awaited<ReturnType<typeof startGateway>> | null = null;
let stopping = false;
async function stop(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    api?.stop();
    gateway?.stop(true);
    await anvil?.stop();
  }
  process.exit(code);
}
// Installed before anvil starts; setupChain hands anvil over as soon as it runs, so a signal during
// setup still stops it.
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

try {
  if (SMALL)
    throw new Error("the stub's chain has no settled day before the launch's; use the real stack");
  const chain = await setupChain(ANVIL_PORT, (a) => {
    anvil = a;
  });
  // The site is built with this address: DeployLocal is deterministic from a fresh anvil.
  const expected = envFactory();
  if (getAddress(chain.factory) !== expected) {
    throw new Error(
      `DeployLocal factory ${chain.factory} differs from VITE_CLOSARI_FACTORY ${expected} in env/devnet/.env.devnet`,
    );
  }
  gateway = await startGateway(chain.chain, chain.factory);
  api = startStubApi({
    rpc: chain.rpc,
    factory: chain.factory,
    port: API_PORT,
    relayerKey: keyOf(3),
    dayId: chain.dayId,
    settlementPath: join(SITE, "test", "fixtures", "settlement.json"),
    tokens: chain.tokens,
  });
  console.log(`factory ${chain.factory}`);
  console.log(`api ${api.url}`);
  console.log("READY");
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  await stop(1);
}
