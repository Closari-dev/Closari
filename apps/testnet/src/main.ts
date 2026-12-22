import { jsonLogger, safeErrorText } from "@closari/service";
import { WrongChainError } from "./chain.ts";
import { loadTestnetConfig } from "./config.ts";
import { openTestnet } from "./open.ts";
import { serveTestnet } from "./server.ts";

const log = jsonLogger();

try {
  const cfg = loadTestnetConfig(process.env);
  const deps = await openTestnet(cfg, { log });
  const server = serveTestnet(deps, { hostname: cfg.host, port: cfg.port });
  log("info", "testnet gateway started", {
    port: server.port,
    faucet: deps.faucet?.address ?? "off",
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      log("info", "testnet gateway stopping", { signal: sig });
      server.stop();
      process.exit(0);
    });
} catch (e) {
  // One line and exit code 1. Only the service's own texts are printed whole: any other error can hold the RPC URL.
  const known = e instanceof WrongChainError || (e instanceof Error && e.name === "ConfigError");
  const code = (e as { code?: unknown } | null)?.code;
  log("error", "testnet gateway refused to start", {
    error: known ? (e as Error).message : safeErrorText(e),
    ...(typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? { code } : {}),
  });
  process.exit(1);
}
