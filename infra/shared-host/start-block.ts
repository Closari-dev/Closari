// Prints the first block of the devnet deployment from forge's broadcast file, or 1 when there is none.
import { existsSync, readFileSync } from "node:fs";

const path = process.argv[2] ?? "";
if (!existsSync(path)) {
  console.error(`no broadcast file at ${path}; using START_BLOCK=1 (the devnet starts at block 0)`);
  console.log(1);
} else {
  const run = JSON.parse(readFileSync(path, "utf8")) as { receipts: { blockNumber: string }[] };
  console.log(Math.min(...run.receipts.map((r) => Number(BigInt(r.blockNumber)))));
}
