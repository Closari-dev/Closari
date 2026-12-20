// Prints the first block of the devnet deployment from forge's broadcast file, or 1 when there is none.
import { existsSync, readFileSync } from "node:fs";

const path = process.argv[2] ?? "";
if (!existsSync(path)) {
  console.error(`no broadcast file at ${path}; using START_BLOCK=1 (the devnet starts at block 0)`);
  console.log(1);
} else {
  const run = JSON.parse(readFileSync(path, "utf8")) as { receipts?: { blockNumber: string }[] };
  const blocks = (run.receipts ?? []).map((r) => Number(BigInt(r.blockNumber)));
  if (blocks.length === 0) {
    console.error(`${path} has no receipts: cannot tell the deployment block`);
    process.exit(1);
  }
  console.log(Math.min(...blocks));
}
