// The price mirror's entry. `--start-prices NVDA,TSLA` prints the real prices for DeployLocal's environment instead,
// with SOURCE_RPC_URL as its only setting.
import { createAlerts, jsonLogger, safeErrorText } from "@closari/service";
import { OwnError } from "../chain.ts";
import { loadMirrorConfig } from "./config.ts";
import { SOURCE_CHAIN_ID } from "./mirror.ts";
import { openMirror, pauseSeconds, sourceClient, startPrices } from "./open.ts";

const log = jsonLogger();

/** One line and exit code 1. Only the service's own texts are printed whole: any other error can hold an RPC URL. */
function refuse(e: unknown): never {
  const own = e instanceof OwnError || (e instanceof Error && e.name === "ConfigError");
  log("error", "price mirror refused to start", {
    error: own ? (e as Error).message : safeErrorText(e),
  });
  process.exit(1);
}

async function printStartPrices(list: string): Promise<void> {
  const url = process.env.SOURCE_RPC_URL?.trim();
  if (!url) throw new OwnError("SOURCE_RPC_URL is required");
  const source = sourceClient(url);
  if ((await source.getChainId()) !== SOURCE_CHAIN_ID)
    throw new OwnError(`SOURCE_RPC_URL is not on chain ${SOURCE_CHAIN_ID}`);
  const tickers = list.split(",").map((t) => t.trim());
  for (const line of await startPrices(source, tickers)) console.log(line);
}

async function run(): Promise<void> {
  const cfg = loadMirrorConfig(process.env);
  const alerts = createAlerts({ log, webhookUrl: cfg.alertWebhookUrl });
  const { mirror, feeds, address } = await openMirror(cfg, { log, alerts });
  log("info", "price mirror started", { address, tickers: feeds.map((f) => f.ticker) });
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      stopping = true;
      log("info", "price mirror stopping", { signal: sig });
    });
  let failures = 0;
  let ready = false;
  while (!stopping) {
    const r = await mirror.pass();
    failures = r.ok ? 0 : failures + 1;
    if (r.ok && !ready) {
      ready = true;
      // The line to wait for before the keeper starts and lists the other tickers.
      log("info", "price mirror up to date", { tickers: feeds.map((f) => f.ticker) });
    }
    const until = Date.now() + pauseSeconds(cfg.everySeconds, failures) * 1_000;
    while (!stopping && Date.now() < until) await Bun.sleep(250);
  }
  process.exit(0);
}

const at = process.argv.indexOf("--start-prices");
await (at < 0 ? run() : printStartPrices(process.argv[at + 1] ?? "")).catch(refuse);
