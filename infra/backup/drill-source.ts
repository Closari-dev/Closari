// For drill.sh: makes an empty database as production has it (its owner is the indexer's role) and prints its name.
import { migrate, openDb } from "@closari/db";
import { ownedDatabase } from "@closari/db/testing";

const t = await ownedDatabase();
const h = openDb(t.urlAs("closari_indexer"), { max: 1 });
await migrate(h.sql);
await h.close();
console.log(new URL(t.url).pathname.slice(1));
process.exit(0);
