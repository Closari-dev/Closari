// bun run --cwd apps/api relay:pause | relay:resume: flips the database pause flag (spec §8.4 kill switch). Both reset
// the consecutive-revert counter; resume also resolves the relayAutoPaused:* alerts.
import { dbErrorText, openDb } from "@closari/db";
import { pauseRelay, resumeRelay } from "./trade/relay-state.ts";

const action = process.argv[2];
const url = process.env.DATABASE_URL;
if (!url || (action !== "pause" && action !== "resume")) {
  console.error("usage: DATABASE_URL=… bun run src/relay-flag.ts pause|resume");
  process.exit(1);
}
try {
  const h = openDb(url, { max: 1, app: "closari-relay-flag" });
  if (action === "pause") await pauseRelay(h.sql);
  else await resumeRelay(h.sql);
  console.log(`relay ${action === "pause" ? "paused" : "resumed"}`);
  await h.close();
} catch (e) {
  console.error(`relay:${action} failed: ${dbErrorText(e)}`);
  process.exit(1);
}
