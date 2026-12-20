#!/usr/bin/env bun
import { jsonLogger, ServiceConfigError } from "@closari/service";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ApiClient } from "./api/client.ts";
import { loadMcpConfig } from "./config.ts";
import { createServer } from "./server.ts";

/** Spec D10: no forwarding headers. D11: the key from the client's config. stdout is the protocol. */
export function startStdio(env: Record<string, string | undefined> = process.env) {
  const cfg = loadMcpConfig(env, "stdio");
  const log = jsonLogger((l) => process.stderr.write(`${l}\n`));
  const api = new ApiClient({
    baseUrl: cfg.apiUrl,
    timeoutMs: cfg.timeoutMs,
    apiKey: cfg.apiKey,
    forward: null,
    headerNames: cfg.outHeaders,
  });
  return serveStdio(() => createServer({ api, cfg, log }));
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
