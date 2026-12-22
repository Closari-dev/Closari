// bun run replay <command>: the settlement replay's tools (M8 spec §6).
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { verifyDataset, writeDataset } from "./dataset.ts";
import { syntheticDataset } from "./synthetic.ts";

const DATASETS = join(import.meta.dir, "../../../replay/datasets");
const USAGE = `usage: bun run replay <command>
  generate      write the synthetic dataset to replay/datasets/synthetic
  verify [id]   check one dataset in replay/datasets, or all of them`;

function generate(): number {
  const dir = join(DATASETS, "synthetic");
  rmSync(dir, { recursive: true, force: true });
  writeDataset(dir, syntheticDataset());
  return verify("synthetic");
}

function verify(id?: string): number {
  const ids = id === undefined ? readdirSync(DATASETS).sort() : [id];
  let bad = 0;
  for (const name of ids) {
    const errors = verifyDataset(join(DATASETS, name));
    if (errors.length > 0) bad += 1;
    console.log(errors.length > 0 ? `${name}: ${errors.join(`\n${name}: `)}` : `${name}: ok`);
  }
  return bad > 0 ? 1 : 0;
}

const [command, ...args] = process.argv.slice(2);
if (command === "generate" && args.length === 0) process.exit(generate());
if (command === "verify" && args.length <= 1) process.exit(verify(args[0]));
console.error(USAGE);
process.exit(1);
