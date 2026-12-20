// bun run --cwd apps/api relay:pause | relay:resume: flips the database pause flag (spec §8.4 kill switch).
import { openDb, setState } from "@closari/db";

const action = process.argv[2];
const url = process.env.DATABASE_URL;
if (!url || (action !== "pause" && action !== "resume")) {
  console.error("usage: DATABASE_URL=… bun run src/relay-flag.ts pause|resume");
  process.exit(1);
}
const h = openDb(url, { max: 1, app: "closari-relay-flag" });
await setState(h.sql, "relay.paused", action === "pause");
console.log(`relay ${action === "pause" ? "paused" : "resumed"}`);
await h.close();
