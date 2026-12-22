import { openDb } from "../src/client.ts";
import { dbErrorText } from "../src/error-text.ts";
import { migrate } from "../src/migrate.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
try {
  const h = openDb(url, { max: 1, app: "closari-migrate" });
  console.log(`schema version ${await migrate(h.sql)}`);
  await h.close();
} catch (e) {
  // migrate()'s own refusals start with "migrate: " and hold no secret.
  const own = e instanceof Error && e.message.startsWith("migrate: ");
  console.error(own ? e.message : `migrate: ${dbErrorText(e)}`);
  process.exit(1);
}
