// bun run replay <command>: the settlement replay's tools (M8 spec §6).
import { existsSync, readdirSync, rmSync } from "node:fs";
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

export function verify(id?: string, datasets = DATASETS): number {
  const all = () => (existsSync(datasets) ? readdirSync(datasets).sort() : []);
  const ids = id === undefined ? all() : [id];
  if (ids.length === 0) {
    console.error("there is no dataset in replay/datasets");
    return 1;
  }
  let bad = 0;
  for (const name of ids) {
    const { errors, tokenDays } = verifyDataset(join(datasets, name));
    if (errors.length > 0) bad += 1;
    const found = errors.length > 0 ? errors : [`ok, ${tokenDays} token-days`];
    for (const line of found) console.log(`${name}: ${line}`);
  }
  return bad > 0 ? 1 : 0;
}

function main([command, ...args]: string[]): number {
  if (command === "generate" && args.length === 0) return generate();
  if (command === "verify" && args.length <= 1) return verify(args[0]);
  console.error(USAGE);
  return 1;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
