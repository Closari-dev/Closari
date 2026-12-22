// bun run replay <command>: the settlement replay's tools (M8 spec §6).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compare } from "./compare.ts";
import { readDataset, verifyDataset, writeDataset } from "./dataset.ts";
import { hints } from "./prepare.ts";
import { replay } from "./reference.ts";
import { syntheticDataset } from "./synthetic.ts";

const ROOT = join(import.meta.dir, "../../..");
const DATASETS = join(ROOT, "replay/datasets");
const OUT = join(ROOT, "replay/out");
const USAGE = `usage: bun run replay <command>
  generate         write the synthetic dataset to replay/datasets/synthetic
  verify [id]      check one dataset in replay/datasets, or all of them
  run <id>         every step below, in order
  reference <id>   replay the dataset with @closari/core
  prepare <id>     look up the round ids the keeper would settle with
  logic <id>       replay it through the contracts, with forge
  compare <id>     compare the two replays value by value
The steps write to replay/out/<id>.`;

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

// ------------------------------------------------------------------ the steps of a replay

const REFERENCE = "reference.jsonl";
const HINTS = "hints.jsonl";
const SOLIDITY = "solidity.jsonl";

function writeLines(id: string, file: string, rows: readonly object[]): number {
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, file), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  console.log(`${id}: ${file}, ${rows.length} token-days`);
  return 0;
}
const readLines = (id: string, file: string): object[] =>
  readFileSync(join(OUT, id, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));

/** Runs contracts/test/ReplayLogic.t.sol, which writes solidity.jsonl. The one of an earlier run is removed before, so
 *  that a run that did nothing cannot pass. */
function logic(id: string): number {
  rmSync(join(OUT, id, SOLIDITY), { force: true });
  // 35 token-days use 0.3 billion gas; forge stops a test at about 1 billion unless told otherwise.
  const forge = [
    "forge",
    "test",
    "--match-path",
    "test/ReplayLogic.t.sol",
    "--gas-limit",
    "1000000000000",
  ];
  const { exitCode } = Bun.spawnSync(forge, {
    cwd: join(ROOT, "contracts"),
    env: { ...process.env, REPLAY: id },
    stdio: ["ignore", "inherit", "inherit"],
  });
  return exitCode;
}

function compareWithReference(id: string): number {
  const missing = [REFERENCE, SOLIDITY].filter((f) => !existsSync(join(OUT, id, f)));
  if (missing.length > 0) {
    console.error(`${id}: ${missing.join(" and ")} missing in replay/out/${id}`);
    return 1;
  }
  const { tokenDays } = verifyDataset(join(DATASETS, id));
  const other = { name: "solidity", lines: readLines(id, SOLIDITY) };
  const c = compare(readLines(id, REFERENCE), other, tokenDays);
  for (const error of c.errors) console.error(error);
  if (c.errors.length > 0) {
    console.error(`${id}: the two replays do not agree, ${c.errors.length} errors`);
    return 1;
  }
  console.log(`${id}: no difference on ${c.tokenDays} token-days, ${c.values} values`);
  if (c.unmeasured > 0)
    console.log(
      `${id}: corporate-action and pause guards not measured on ${c.unmeasured} token-days`,
    );
  return 0;
}

const STEPS: Record<string, (id: string) => number | Promise<number>> = {
  reference: (id) => writeLines(id, REFERENCE, replay(readDataset(join(DATASETS, id)))),
  prepare: async (id) => writeLines(id, HINTS, await hints(readDataset(join(DATASETS, id)))),
  logic,
  compare: compareWithReference,
};

/** Every step starts with the dataset: nothing is replayed that does not verify. */
async function steps(id: string, names: readonly string[]): Promise<number> {
  if (verify(id) !== 0) return 1;
  for (const name of names) {
    const code = (await STEPS[name]?.(id)) ?? 1;
    if (code !== 0) return code;
  }
  return 0;
}

async function main([command = "", ...args]: string[]): Promise<number> {
  const [id] = args;
  if (command === "generate" && args.length === 0) return generate();
  if (command === "verify" && args.length <= 1) return verify(id);
  if (id !== undefined && args.length === 1) {
    if (command === "run") return steps(id, Object.keys(STEPS));
    if (Object.hasOwn(STEPS, command)) return steps(id, [command]);
  }
  console.error(USAGE);
  return 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
