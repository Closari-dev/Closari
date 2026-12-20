import { openDb } from "../src/client.ts";
import { migrate } from "../src/migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const h = openDb(url, { max: 1, app: "closari-migrate" });
console.log(`schema version ${await migrate(h.sql)}`);
await h.close();
