#!/usr/bin/env bun
import { jsonLogger, ServiceConfigError } from "@closari/service";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ApiClient } from "./api/client.ts";
import { chainReaderFor } from "./chain/reader.ts";
import { loadMcpConfig } from "./config.ts";
import { ApiBreaker } from "./mode.ts";
import { createServer } from "./server.ts";

/** Spec D10: no forwarding headers. D11: the key from the client's config. stdout is the protocol. D32: `--recovery`
 *  forces recovery mode; the chain reader is built once when CLOSARI_RPC_URL and CLOSARI_FACTORY are set. */
export function startStdio(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv,
) {
  const cfg = loadMcpConfig(env, "stdio", { recovery: argv.includes("--recovery") });
  const log = jsonLogger((l) => process.stderr.write(`${l}\n`));
  const chain = chainReaderFor(cfg, log);
  log("info", "mcp stdio", { mode: cfg.mode, chain: chain !== null });
  const api = new ApiClient({
    baseUrl: cfg.apiUrl,
    timeoutMs: cfg.timeoutMs,
    apiKey: cfg.apiKey,
    forward: null,
    headerNames: cfg.outHeaders,
  });
  const breaker = new ApiBreaker();
  return serveStdio(() => createServer({ api, cfg, log, chain, breaker }));
}

if (import.meta.main) {
  try {
    startStdio();
  } catch (e) {
    process.stderr.write(
      `${e instanceof ServiceConfigError ? e.message : "mcp stdio failed to start"}\n`,
    );
    process.exit(1);
  }
}
