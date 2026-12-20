import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");

export default defineConfig({
  testDir: ".",
  timeout: 120_000,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: join(here, "..", "..", "test-results"),
  use: {
    baseURL: "http://127.0.0.1:18703",
    // Local runs use the installed Chrome (no browser download); CI installs Playwright's Chromium.
    channel: process.env.CI ? undefined : "chrome",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "bun apps/site/test/e2e/stack.ts",
      url: "http://127.0.0.1:18702/v1/geo",
      timeout: 300_000,
      reuseExistingServer: false,
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: "bun run --cwd apps/site preview",
      url: "http://127.0.0.1:18703",
      timeout: 60_000,
      reuseExistingServer: false,
      cwd: root,
    },
  ],
});
