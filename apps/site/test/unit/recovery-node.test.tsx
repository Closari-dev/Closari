// What somebody needs when Closari's services are down: the real addresses, the block of the deploy, and a node that gives event
// logs. The guide in docs/ and the site's page say the same.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import record from "../../../../contracts/deployments/8453.json";

const ROOT = join(import.meta.dir, "../../../..");
const file = (path: string) => readFileSync(join(ROOT, path), "utf8");
const GUIDE = file("docs/keep-access-to-your-funds.md");
const PAGE = file("apps/site/src/Recovery.jsx");
const LOG_NODE = "https://base-rpc.publicnode.com";

test("the guide names every contract that somebody needs, and the block of the deploy", () => {
  const { factory, pool, oracle, router, timelock, staking } = record.addresses;
  const needed = [factory, pool, oracle, router, timelock, staking, ...Object.values(record.views)];
  for (const address of needed) expect(GUIDE).toContain(address);
  expect(GUIDE).toContain(`"CLOSARI_FACTORY": "${factory}"`);
  expect(GUIDE).toContain(`"CLOSARI_START_BLOCK": "${record.block}"`);
  expect(GUIDE).not.toMatch(/has been deployed yet|<factory address>|<factory deployment block>/);
});

test("the page does not say that nothing is deployed, and has the same block", () => {
  expect(PAGE).not.toMatch(/not deployed yet/);
  expect(PAGE).toContain(`DEPLOY_BLOCK = ${record.block};`);
});

test("no text says that any node will do: most refuse event logs, Base's own too", () => {
  for (const path of [
    "docs/keep-access-to-your-funds.md",
    "apps/site/src/Recovery.jsx",
    "apps/mcp/README.md",
    "apps/mcp/src/copy.ts",
    "infra/runbook-mcp.md",
  ]) {
    const text = file(path).replace(/\s+/g, " ");
    expect([path, /any (Base )?RPC\b/i.exec(text)?.[0]]).toEqual([path, undefined]);
  }
  for (const text of [GUIDE, PAGE]) expect(text).toContain(LOG_NODE);
  expect(GUIDE).toContain("`https://mainnet.base.org`, Base's own, refuses event logs");
});
