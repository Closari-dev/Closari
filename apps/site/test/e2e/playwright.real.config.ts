// `bun run site:e2e:real`: the same smoke against the M5a indexer and API (real-stack.ts) instead of the stub.
// Needs TEST_DATABASE_URL (the TimescaleDB test container, as M5a's services tests). The spec reads
// CLOSARI_E2E_STACK, set here: this file is loaded by the runner and by every worker.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import base from "./playwright.config.ts";

process.env.CLOSARI_E2E_STACK = "real";
// The day that the launch lists (template.ts).
process.env.CLOSARI_E2E_TEMPLATE ??= "small";
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");
const servers = Array.isArray(base.webServer) ? base.webServer : [];
const preview = servers.find((s) => s.command.includes("preview"));
if (!preview) throw new Error("playwright.config.ts has no preview server");

export default defineConfig({
  ...base,
  // A real relay, the indexer's round trip and an API restart take longer than the stub's answers.
  timeout: 180_000,
  webServer: [
    {
      command: "bun apps/site/test/e2e/real-stack.ts",
      url: "http://127.0.0.1:18702/v1/geo",
      // Listing, opening, closing and settling a day on anvil, then the indexer's first catch-up.
      timeout: 600_000,
      reuseExistingServer: false,
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    },
    preview,
  ],
});
