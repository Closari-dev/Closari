// bun run replay <command>: the settlement replay's tools (M8 spec §6).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { safeErrorText } from "@closari/core";
import config from "../../../contracts/config/assets.4663.json";
import { type Asset, collect, openCache } from "./collect.ts";
import { compare } from "./compare.ts";
import { readDataset, verifyDataset, writeDataset } from "./dataset.ts";
import { hints } from "./prepare.ts";
import { RULES, replay } from "./reference.ts";
import { buildReport, type Mismatches, renderReport, type Source, verdict } from "./report.ts";
import { checkChain, PUBLIC_RPC, pacedRpc, viemChain } from "./rpc.ts";
import { isProfile, PROFILES, type Profile, volBpsOf } from "./settings.ts";
import {
  budgetGate,
  byDay,
  type Funding,
  leastPool,
  poolPlan,
  simulate,
  TRADING,
} from "./simulate.ts";
import { syntheticDataset } from "./synthetic.ts";
import { rehearsalEnd, windowEnding } from "./window.ts";

/** The folder that holds replay/. Set REPLAY_ROOT when this runs as one bundled file, outside the repository. */
const ROOT = process.env.REPLAY_ROOT ?? join(import.meta.dir, "../../..");
const DATASETS = join(ROOT, "replay/datasets");
const OUT = join(ROOT, "replay/out");
const REPORTS = join(ROOT, "replay/reports");
const USAGE = `usage: bun run replay <command>
  generate         write the synthetic dataset to replay/datasets/synthetic
  verify [id]      check one dataset in replay/datasets, or all of them
  collect [--end <day>] [--days <n>] [--tickers <A,B>] [--max-calls <n>] [--max-archive-calls <n>]
                   read a dataset from chain 4663; the same command goes on after an interruption
  run <id>         every step below, in order
  reference <id>   replay the dataset with @closari/core
  prepare <id>     look up the round ids the keeper would settle with
  logic <id>       replay it through the contracts, with forge
  compare <id>     compare the two replays value by value
  simulate <id> [--opening <USDG>] [--below <USDG>] [--to <USDG>]
                   what the pool gains or loses when a skilled trader trades the dataset's days
  report <id>      write replay/reports/<id>.md and .json from the runs of both profiles
The steps from run to simulate take a profile after the id: ${Object.keys(PROFILES).join(" (the default) or ")}. They
write to replay/out/<id>/<profile>.`;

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

// ------------------------------------------------------------------ collect

const assets = config.assets as Record<string, { token: string; clFeed: string }>;

function assetOf(ticker: string): Asset {
  const a = assets[ticker];
  if (!a) throw new UsageError(`${ticker} is not in contracts/config/assets.4663.json`);
  return {
    ticker,
    token: a.token as Asset["token"],
    feed: a.clFeed as Asset["feed"],
    tickPrice8: String(config.tickPrice8),
    tieBandBps: config.tieBandBps,
  };
}

/** A mistake in the command line: its own message is safe to print. */
class UsageError extends Error {}

function count(name: string, text: string): number {
  if (!/^[1-9]\d{0,6}$/.test(text)) throw new UsageError(`--${name} needs a whole number above 0`);
  return Number(text);
}

/** Rounds and block times come from RPC_4663, or the public RPC when it is not set. Only the token states need
 *  RPC_4663_ARCHIVE: one call per block, two blocks a day, for all tickers together. */
async function collectCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      end: { type: "string" },
      days: { type: "string", default: "30" },
      tickers: { type: "string", default: config.tickers.join(",") },
      "max-calls": { type: "string", default: "5000" },
      "max-archive-calls": { type: "string", default: "200" },
    },
  });
  const newest = rehearsalEnd(Math.floor(Date.now() / 1000));
  const end = values.end ?? newest;
  if (!/^\d{4}-\d\d-\d\d$/.test(end) || end > newest)
    throw new UsageError(
      `--end needs a day like ${newest}, the newest one that is closed for good`,
    );
  const window = windowEnding(end, count("days", values.days));
  const chosen = values.tickers.split(",").map(assetOf);
  const pace = { pauseMs: 200, retryMs: 1_000, log: (line: string) => console.log(line) };
  const rpc = pacedRpc("public", process.env.RPC_4663 || PUBLIC_RPC, {
    ...pace,
    maxCalls: count("max-calls", values["max-calls"]),
  });
  const archiveUrl = process.env.RPC_4663_ARCHIVE;
  const archive = archiveUrl
    ? pacedRpc("archive", archiveUrl, {
        ...pace,
        maxCalls: count("max-archive-calls", values["max-archive-calls"]),
      })
    : null;
  const id = window.end;
  const from = window.days[0]?.iso;
  console.log(`${id}: ${window.days.length} days from ${from}, ${chosen.length} tickers`);
  if (!archive) console.log(`${id}: RPC_4663_ARCHIVE is not set, so token states stay unknown`);
  try {
    await checkChain(rpc, "public");
    if (archive) await checkChain(archive, "archive");
    const dataset = await collect({
      chain: viemChain(rpc, archive),
      window,
      assets: chosen,
      cache: openCache(join(OUT, id, "collected.jsonl")),
      log: (line) => console.log(`${id}: ${line}`),
    });
    // Written and checked beside the results, and only then to its place: a dataset that fails never gets there.
    const draft = join(OUT, id, "draft");
    rmSync(draft, { recursive: true, force: true });
    writeDataset(draft, dataset);
    const { errors } = verifyDataset(draft);
    for (const error of errors) console.error(`${id}: ${error}`);
    if (errors.length > 0) return 1;
    const place = join(DATASETS, id);
    rmSync(place, { recursive: true, force: true });
    writeDataset(place, dataset);
    rmSync(draft, { recursive: true, force: true });
    return verify(id);
  } finally {
    const used = archive ? `, ${archive.calls()} to the archive RPC` : "";
    console.log(`${id}: ${rpc.calls()} calls to the public RPC${used}`);
  }
}

/** Never the message or the cause of an error from outside: viem's carry the RPC URL, which may hold an API key. */
async function collectSafely(args: string[]): Promise<number> {
  try {
    return await collectCommand(args);
  } catch (e) {
    const parsing =
      e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_");
    if (e instanceof UsageError || parsing) {
      console.error(`${(e as Error).message}\n${USAGE}`);
      return 1;
    }
    console.error(`collect stopped: ${safeErrorText(e)}`);
    console.error("what was read so far is kept: run the same command again to go on");
    return 1;
  }
}

// ------------------------------------------------------------------ the steps of a replay

const REFERENCE = "reference.jsonl";
const HINTS = "hints.jsonl";
const SOLIDITY = "solidity.jsonl";
const SETTINGS = "settings.json";
/** Which contracts and which dataset solidity.jsonl came from. */
const SOURCE = "source.json";

/** One dataset with one profile, and the folder of its results. */
type Run = { id: string; profile: Profile; name: string; out: string };

function writeLines({ name, out }: Run, file: string, rows: readonly object[]): number {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, file), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  console.log(`${name}: ${file}, ${rows.length} token-days`);
  return 0;
}
const readLines = ({ out }: Run, file: string): object[] =>
  readFileSync(join(out, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));

/** Runs contracts/test/ReplayLogic.t.sol, which writes solidity.jsonl. The one of an earlier run is removed before, so
 *  that a run that did nothing cannot pass. */
function logic({ id, profile, out }: Run): number {
  for (const file of [SOLIDITY, SOURCE]) rmSync(join(out, file), { force: true });
  const source = sourceOf(id);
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
    env: { ...process.env, REPLAY: id, REPLAY_PROFILE: profile },
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (exitCode === 0) writeFileSync(join(out, SOURCE), `${JSON.stringify(source)}\n`);
  return exitCode;
}

function git(...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd: ROOT });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
  return p.stdout.toString().trim();
}

/** What a result depends on, as it is on disk now. `changed` lists files that no commit holds. */
function sourceOf(id: string): Source & { changed: string[] } {
  const manifest = readFileSync(join(DATASETS, id, "manifest.json"));
  const code = [
    ...["contracts/src", "contracts/test/ReplayLogic.t.sol", "packages/core/src"],
    ...["apps/keeper/src", "apps/replay/src"],
  ];
  return {
    dataset: { id, manifestSha256: new Bun.CryptoHasher("sha256").update(manifest).digest("hex") },
    contracts: {
      commit: git("rev-parse", "HEAD"),
      tree: git("rev-parse", "HEAD:contracts/src"),
    },
    changed: git("status", "--porcelain", "--", ...code)
      .split("\n")
      .filter((line) => line !== ""),
  };
}

function compareWithReference(run: Run): number {
  const { id, profile, name } = run;
  const missing = [REFERENCE, SOLIDITY].filter((f) => !existsSync(join(run.out, f)));
  if (missing.length > 0) {
    console.error(`${name}: ${missing.join(" and ")} missing in replay/out/${id}/${profile}`);
    return 1;
  }
  const { tokenDays } = verifyDataset(join(DATASETS, id));
  const other = { name: "solidity", lines: readLines(run, SOLIDITY) };
  const c = compare(readLines(run, REFERENCE), other, tokenDays);
  for (const error of c.errors) console.error(error);
  if (c.errors.length > 0) {
    console.error(`${name}: the two replays do not agree, ${c.errors.length} errors`);
    return 1;
  }
  console.log(`${name}: no difference on ${c.tokenDays} token-days, ${c.values} values`);
  if (c.unmeasured > 0)
    console.log(
      `${name}: corporate-action and pause guards not measured on ${c.unmeasured} token-days`,
    );
  return 0;
}

/** What the contracts need besides the dataset: the keeper's round ids, and the settings of the profile. */
async function prepare(run: Run): Promise<number> {
  const d = readDataset(join(DATASETS, run.id));
  const { strikeBps, edgeBps, budget } = PROFILES[run.profile];
  const volBps = Object.fromEntries(
    d.manifest.tickers.map(({ ticker }) => [ticker, volBpsOf(ticker)]),
  );
  const code = writeLines(run, HINTS, await hints(d));
  const settings = { strikeBps, edgeBps, budget: String(budget), volBps };
  writeFileSync(join(run.out, SETTINGS), `${JSON.stringify(settings)}\n`);
  return code;
}

/** Prints the simulation and keeps every market's result in replay/out. Fails when a market could cost the pool more than
 *  its budget: by the market's own arithmetic that cannot happen, so it would be a bug. */
function simulation(id: string, profile: Profile, asked: Partial<Funding>): number {
  if (verify(id) !== 0) return 1;
  const settings = PROFILES[profile];
  const trading = { ...TRADING, baseFeeBps: settings.baseFeeBps };
  const rows = simulate(readDataset(join(DATASETS, id)), settings, trading);
  const out = join(OUT, id, profile);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "simulation.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));

  const days = byDay(rows);
  const results = days.map((x) => x.result);
  const mean = results.reduce((a, b) => a + b, 0) / days.length;
  const spread = results.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, days.length - 1);
  const worst = days.reduce((a, b) => (b.result < a.result ? b : a));
  const gate = budgetGate(rows);
  const perDay = Math.max(...days.map(({ iso }) => rows.filter((r) => r.iso === iso).length));
  const least = leastPool(settings, perDay);
  // Under this, one bad day could leave too little for the next listing.
  const safe = least + (perDay * Number(settings.budget)) / 1e6;
  const opening = asked.opening ?? Math.ceil(safe / 1_000) * 1_000;
  const funding = { opening, least, below: asked.below ?? safe, to: asked.to ?? opening };
  const plan = poolPlan(days, funding);
  const usdg = (x: number) => `${Math.round(x).toLocaleString("en-US")} USDG`;
  const say = (line: string) => console.log(`${id} ${profile}: ${line}`);
  say(
    `simulation on ${days.length} days that are over, ${gate.markets} markets, one skilled trader`,
  );
  say(`the pool a day ${usdg(mean)}, standard error ${usdg(Math.sqrt(spread / days.length))}`);
  say(
    `worst day ${usdg(worst.result)} on ${worst.iso}, ${results.filter((x) => x < 0).length} days down`,
  );
  say(
    `it lists with ${usdg(least)} or more; ${usdg(safe)} survives the worst day the budgets allow`,
  );
  say(`to list on every day without a top-up it needed ${usdg(plan.needed)} at the start`);
  say(
    plan.stopsOn === null
      ? `from ${usdg(opening)} it lists on every day and ends with ${usdg(plan.end)}`
      : `from ${usdg(opening)} it lists on ${plan.lists} days and is too small on ${plan.stopsOn}, with ${usdg(plan.end)}`,
  );
  say(
    `filled to ${usdg(funding.to)} whenever it is under ${usdg(funding.below)} after a day: ${plan.topUps.length} times, ${usdg(plan.topUps.reduce((a, x) => a + x.amount, 0))} in all`,
  );
  const passed = gate.above === 0;
  say(
    `budget gate ${passed ? "passed" : "FAILED"}: ${gate.above} markets above their budget, the most one could cost is ${(gate.largest * 100).toFixed(2)}% of it`,
  );
  return passed ? 0 : 1;
}

function simulateCommand([id, ...rest]: string[]): number | null {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { opening: { type: "string" }, below: { type: "string" }, to: { type: "string" } },
  });
  const [profile = "launch", ...more] = positionals;
  const asked = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)]));
  const wrong = Object.values(asked).some((x) => !(x > 0));
  if (id === undefined || more.length > 0 || !isProfile(profile) || wrong) return null;
  return simulation(id, profile, asked);
}

/** The differences of one finished replay, when it ran on the contracts and the dataset that the report is about. */
function mismatches(id: string, profile: Profile, file: string, now: Source): Mismatches {
  const out = join(OUT, id, profile);
  const command = `bun run replay run ${id} ${profile}`;
  if (![file, SOURCE].every((f) => existsSync(join(out, f))))
    return { missing: `not run: ${command}` };
  const ran = JSON.parse(readFileSync(join(out, SOURCE), "utf8")) as ReturnType<typeof sourceOf>;
  const same =
    ran.changed.length === 0 &&
    ran.contracts.tree === now.contracts.tree &&
    ran.dataset.manifestSha256 === now.dataset.manifestSha256;
  if (!same)
    return { missing: `run on other contracts or data, or before a commit; repeat ${command}` };
  const d = readDataset(join(DATASETS, id));
  const reference = replay(d, RULES, PROFILES[profile]);
  const lines = readLines({ id, profile, name: id, out }, file);
  const { errors, tokenDays } = compare(reference, { name: "solidity", lines }, reference.length);
  return { count: errors.length, tokenDays };
}

function report(id: string): number {
  if (verify(id) !== 0) return 1;
  const { changed, ...source } = sourceOf(id);
  if (changed.length > 0) {
    console.error(
      `commit these first, a report has to name the code it is about:\n${changed.join("\n")}`,
    );
    return 1;
  }
  const missing = { missing: "the fork replay has not run" };
  const of = (p: Profile) => ({ logic: mismatches(id, p, SOLIDITY, source), fork: missing });
  const r = buildReport(readDataset(join(DATASETS, id)), source, {
    launch: of("launch"),
    production: of("production"),
  });
  mkdirSync(REPORTS, { recursive: true });
  writeFileSync(join(REPORTS, `${id}.json`), `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(join(REPORTS, `${id}.md`), renderReport(r));
  for (const s of r.sections) console.log(`${id} ${s.profile}: ${verdict(s)}`);
  return 0;
}

const STEPS: Record<string, (run: Run) => number | Promise<number>> = {
  reference: (run) =>
    writeLines(
      run,
      REFERENCE,
      replay(readDataset(join(DATASETS, run.id)), RULES, PROFILES[run.profile]),
    ),
  prepare,
  logic,
  compare: compareWithReference,
};

/** Every step starts with the dataset: nothing is replayed that does not verify. */
async function steps(id: string, profile: Profile, names: readonly string[]): Promise<number> {
  if (verify(id) !== 0) return 1;
  const run = { id, profile, name: `${id} ${profile}`, out: join(OUT, id, profile) };
  for (const name of names) {
    const code = (await STEPS[name]?.(run)) ?? 1;
    if (code !== 0) return code;
  }
  return 0;
}

async function main([command = "", ...args]: string[]): Promise<number> {
  const [id, profile = "production"] = args;
  if (command === "generate" && args.length === 0) return generate();
  if (command === "verify" && args.length <= 1) return verify(id);
  if (command === "collect") return collectSafely(args);
  if (command === "simulate") {
    const code = simulateCommand(args);
    if (code !== null) return code;
  }
  if (command === "report" && id !== undefined && args.length === 1) return report(id);
  if (id !== undefined && args.length <= 2 && isProfile(profile)) {
    if (command === "run") return steps(id, profile, Object.keys(STEPS));
    if (Object.hasOwn(STEPS, command)) return steps(id, profile, [command]);
  }
  console.error(USAGE);
  return 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
