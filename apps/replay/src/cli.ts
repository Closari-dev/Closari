// bun run replay <command>: the settlement replay's tools (M8 spec §6).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { safeErrorText } from "@closari/core";
import config from "../../../contracts/config/assets.4663.json";
import { BASE, type ChainInfo, chainOf, ROBINHOOD } from "./chains.ts";
import { type Asset, collect, openCache } from "./collect.ts";
import { compare } from "./compare.ts";
import { cut } from "./cut.ts";
import { readDataset, verifyDataset, writeDataset } from "./dataset.ts";
import { hints } from "./prepare.ts";
import { RULES, replay } from "./reference.ts";
import { startRelay } from "./relay.ts";
import {
  buildReport,
  type Mismatches,
  REPORTED,
  renderReport,
  type Source,
  verdict,
} from "./report.ts";
import { checkChain, pacedRpc, viemChain } from "./rpc.ts";
import { isProfile, PROFILES, type Profile, volBpsOf } from "./settings.ts";
import {
  budgetGate,
  byDay,
  type Funding,
  leastPool,
  poolPlan,
  simulate,
  tradingOf,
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
  collect [--chain base] [--id <name>] [--end <day>] [--days <n>] [--tickers <A,B>] [--max-calls <n>]
          [--max-archive-calls <n>]
                   read a dataset from chain 4663, or from Base; the same command goes on after an interruption
  run <id>         every step below, in order
  reference <id>   replay the dataset with @closari/core
  prepare <id>     look up the round ids the keeper would settle with
  logic <id>       replay it through the contracts, with forge
  compare <id>     compare the two replays value by value
  fork <id> [--days <n>] [--max-calls <n>]
                   replay the launch stocks over the newest days on an archive fork of the chain
  simulate <id> [--opening <USDG>] [--below <USDG>] [--to <USDG>]
                   what the pool gains or loses when a skilled trader trades the dataset's days
  report <id> [--beside <id>]
                   write replay/reports/<id>.md and .json from the runs of the profiles. --beside names a dataset with more
                   days: the report then says what the launch profile gave on them
The steps from run to simulate take a profile after the id: production (the default), launch or nine. They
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

function assetOf(chain: ChainInfo, ticker: string): Asset {
  const a = chain.assets[ticker];
  if (!a) throw new UsageError(`${ticker} has no feed for the replay on ${chain.name}`);
  return {
    ticker,
    token: a.token as Asset["token"],
    feed: a.clFeed as Asset["feed"],
    tickPrice8: a.tickPrice8,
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
 *  RPC_4663_ARCHIVE: one call per block, two blocks a day, for all tickers together. With `--chain base` the variables are
 *  RPC_8453 and RPC_8453_ARCHIVE. Base's public RPC answers for old blocks too, so it stands in for both. */
async function collectCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      chain: { type: "string", default: "robinhood" },
      id: { type: "string" },
      end: { type: "string" },
      days: { type: "string", default: "30" },
      tickers: { type: "string" },
      "max-calls": { type: "string", default: "5000" },
      "max-archive-calls": { type: "string", default: "200" },
    },
  });
  if (values.chain !== "robinhood" && values.chain !== "base")
    throw new UsageError("--chain is robinhood or base");
  const info = values.chain === "base" ? BASE : ROBINHOOD;
  if (values.id !== undefined && !/^20\d\d-[a-z0-9-]+$/.test(values.id))
    throw new UsageError("--id is a name like 2026-12-23-base");
  const newest = rehearsalEnd(Math.floor(Date.now() / 1000));
  const end = values.end ?? newest;
  if (!/^\d{4}-\d\d-\d\d$/.test(end) || end > newest)
    throw new UsageError(
      `--end needs a day like ${newest}, the newest one that is closed for good`,
    );
  const window = windowEnding(end, count("days", values.days));
  const tickers =
    values.tickers?.split(",") ?? (info === BASE ? (PROFILES.launch.stocks ?? []) : config.tickers);
  const chosen = tickers.map((t) => assetOf(info, t));
  const pace = { pauseMs: 200, retryMs: 1_000, log: (line: string) => console.log(line) };
  const publicUrl = process.env[`RPC_${info.id}`] || info.publicRpc;
  const rpc = pacedRpc("public", publicUrl, {
    ...pace,
    maxCalls: count("max-calls", values["max-calls"]),
  });
  const archiveUrl =
    process.env[`RPC_${info.id}_ARCHIVE`] || (info === BASE ? info.publicRpc : undefined);
  const archive = archiveUrl
    ? pacedRpc("archive", archiveUrl, {
        ...pace,
        maxCalls: count("max-archive-calls", values["max-archive-calls"]),
      })
    : null;
  const id = values.id ?? (info === BASE ? `${window.end}-base` : window.end);
  const from = window.days[0]?.iso;
  console.log(`${id}: ${window.days.length} days from ${from}, ${chosen.length} tickers`);
  if (!archive) console.log(`${id}: RPC_4663_ARCHIVE is not set, so token states stay unknown`);
  try {
    await checkChain(rpc, "public", info.id);
    if (archive) await checkChain(archive, "archive", info.id);
    const dataset = await collect({
      chain: viemChain(rpc, archive, info),
      info,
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
const FORK = "fork.jsonl";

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
    ...[
      "contracts/src",
      "contracts/test/ReplayLogic.t.sol",
      "contracts/test/fork/ReplayFork.t.sol",
    ],
    "packages/core/src",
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
async function prepare(run: Run, d = readDataset(join(DATASETS, run.id))): Promise<number> {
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
  const d = readDataset(join(DATASETS, id));
  const { coin } = chainOf(d.manifest.chain);
  const rows = simulate(d, settings, tradingOf(settings));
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
  const opening = asked.opening ?? settings.pool ?? Math.ceil(safe / 1_000) * 1_000;
  const funding = { opening, least, below: asked.below ?? safe, to: asked.to ?? opening };
  const plan = poolPlan(days, funding);
  // Cents only for a small pool.
  const digits = least < 1_000 ? 2 : 0;
  const usdg = (x: number) =>
    `${x.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${coin}`;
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
function mismatches(
  { id, profile, out }: Omit<Run, "name">,
  [file, command]: [string, string],
  now: Source,
  dataset = join(DATASETS, id),
): Mismatches {
  if (![file, SOURCE].every((f) => existsSync(join(out, f))))
    return { missing: `not run: ${command}` };
  const ran = JSON.parse(readFileSync(join(out, SOURCE), "utf8")) as ReturnType<typeof sourceOf>;
  const same =
    ran.changed.length === 0 &&
    ran.contracts.tree === now.contracts.tree &&
    ran.dataset.manifestSha256 === now.dataset.manifestSha256;
  if (!same)
    return { missing: `run on other contracts or data, or before a commit; repeat ${command}` };
  const d = readDataset(dataset);
  const reference = replay(d, RULES, PROFILES[profile]);
  const lines = readLines({ id, profile, name: id, out }, file);
  const { errors, tokenDays } = compare(reference, { name: "solidity", lines }, reference.length);
  const stocks = d.manifest.tickers.map((t) => t.ticker);
  return { count: errors.length, tokenDays, ...(file === FORK ? { of: stocks.join(", ") } : {}) };
}

function reportCommand([id, ...rest]: string[]): number | null {
  const { values } = parseArgs({ args: rest, options: { beside: { type: "string" } } });
  return id === undefined ? null : report(id, values.beside);
}

function report(id: string, beside?: string): number {
  if (verify(id) !== 0 || (beside !== undefined && verify(beside) !== 0)) return 1;
  const { changed, ...source } = sourceOf(id);
  if (changed.length > 0) {
    console.error(
      `commit these first, a report has to name the code it is about:\n${changed.join("\n")}`,
    );
    return 1;
  }
  const forked = join(OUT, id, "fork");
  const of = (profile: Profile) => ({
    logic: mismatches(
      { id, profile, out: join(OUT, id, profile) },
      [SOLIDITY, `bun run replay run ${id} ${profile}`],
      source,
    ),
    fork: mismatches(
      { id, profile, out: join(forked, profile) },
      [FORK, `bun run replay fork ${id}`],
      source,
      join(forked, "dataset"),
    ),
  });
  const d = readDataset(join(DATASETS, id));
  // The production profile was made for Robinhood Chain's twelve stocks. On Base only the launch is reported.
  const r = buildReport(
    d,
    source,
    {
      launch: of("launch"),
      ...(chainOf(d.manifest.chain).id === ROBINHOOD.id ? { production: of("production") } : {}),
    },
    beside === undefined
      ? undefined
      : {
          data: readDataset(join(DATASETS, beside)),
          dataset: sourceOf(beside).dataset,
        },
  );
  mkdirSync(REPORTS, { recursive: true });
  writeFileSync(join(REPORTS, `${id}.json`), `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(join(REPORTS, `${id}.md`), renderReport(r));
  for (const s of r.sections) console.log(`${id} ${s.profile}: ${verdict(s)}`);
  return 0;
}

// ------------------------------------------------------------------ the fork replay

/** Archive calls for one block: its header, the beacon and its implementation; and for each stock its token, its feed and
 *  the feed's aggregator, with the storage that a listing or a settlement reads. A rough figure, on the high side. */
const CALLS_PER_BLOCK = { shared: 10, stock: 28 };

/** Layer 3 (M8 spec §6.4): the launch stocks over the newest days, on the real feeds and tokens. Both profiles read the same
 *  blocks, so the second one costs next to nothing. On Base the stock tokens are part of the node's software, which forge
 *  does not have: the feeds are the real ones there, and mock tokens say what the dataset read from the real ones. */
async function forkCommand([id, ...rest]: string[]): Promise<number | null> {
  const { values } = parseArgs({
    args: rest,
    options: {
      days: { type: "string", default: "5" },
      "max-calls": { type: "string", default: "2000" },
    },
  });
  if (id === undefined) return null;
  const [days, maxCalls] = [count("days", values.days), count("max-calls", values["max-calls"])];
  if (verify(id) !== 0) return 1;
  const whole = readDataset(join(DATASETS, id));
  const chain = chainOf(whole.manifest.chain);
  const isBase = chain.id === BASE.id;
  const variable = `RPC_${chain.id}_ARCHIVE`;
  const rpc = process.env[variable] || (isBase ? chain.publicRpc : undefined);
  if (!rpc) {
    console.error(
      `${variable} is not set: the fork replay needs an archive RPC of chain ${chain.id}`,
    );
    return 1;
  }
  const base = join(OUT, id, "fork");
  const stocks = (PROFILES.launch.stocks ?? []).filter((t) =>
    whole.manifest.tickers.some((x) => x.ticker === t),
  );
  const d = cut(whole, stocks, days);
  const place = join(base, "dataset");
  rmSync(place, { recursive: true, force: true });
  writeDataset(place, d);
  const { errors, tokenDays } = verifyDataset(place);
  for (const error of errors) console.error(`${id} fork: ${error}`);
  if (errors.length > 0) return 1;

  const say = (line: string) => console.log(`${id} fork: ${line}`);
  const relay = startRelay({
    rpc,
    cache: openCache(join(base, "answers.jsonl")),
    maxCalls,
    pauseMs: isBase ? 200 : 50,
    retryMs: 1_000,
    log: say,
  });
  try {
    const blocks = 2 * days;
    const expected = blocks * (CALLS_PER_BLOCK.shared + CALLS_PER_BLOCK.stock * stocks.length);
    say(`${stocks.join(", ")} on ${tokenDays / stocks.length} days, ${blocks} blocks`);
    say(`expects up to about ${expected} archive calls for a run that knows nothing yet`);
    say(`${relay.calls()} calls were made by earlier runs, the limit for all runs is ${maxCalls}`);
    let bad = 0;
    for (const profile of isBase ? (["launch"] as const) : REPORTED) {
      const run = { id, profile, name: `${id} fork ${profile}`, out: join(base, profile) };
      if ((await prepare(run, d)) !== 0) return 1;
      for (const file of [FORK, SOURCE]) rmSync(join(run.out, file), { force: true });
      const source = sourceOf(id);
      const forge = ["forge", "test", "--match-path", "test/fork/ReplayFork.t.sol"];
      const { RPC_4663: _, RPC_8453: __, ...env } = process.env;
      const p = Bun.spawn([...forge, "--gas-limit", "1000000000000"], {
        cwd: join(ROOT, "contracts"),
        env: {
          ...env,
          RPC_8453_ARCHIVE: relay.url,
          REPLAY_FORK: `${id}/fork`,
          REPLAY_PROFILE: profile,
          ...(isBase ? { REPLAY_FORK_MOCK_TOKENS: "true" } : {}),
        },
        stdio: ["ignore", "inherit", "inherit"],
      });
      if ((await p.exited) !== 0) {
        const why = relay.refused();
        if (why) console.error(`${run.name}: ${why}`);
        return 1;
      }
      writeFileSync(join(run.out, SOURCE), `${JSON.stringify(source)}\n`);
      const other = { name: "the fork", lines: readLines(run, FORK) };
      const c = compare(replay(d, RULES, PROFILES[profile]), other, tokenDays);
      for (const error of c.errors) console.error(`${run.name}: ${error}`);
      if (c.errors.length > 0) bad += 1;
      else
        console.log(`${run.name}: no difference on ${c.tokenDays} token-days, ${c.values} values`);
    }
    return bad > 0 ? 1 : 0;
  } finally {
    say(`${relay.calls()} archive calls in all runs so far`);
    await relay.stop();
  }
}

const STEPS: Record<string, (run: Run) => number | Promise<number>> = {
  reference: (run) =>
    writeLines(
      run,
      REFERENCE,
      replay(readDataset(join(DATASETS, run.id)), RULES, PROFILES[run.profile]),
    ),
  prepare: (run) => prepare(run),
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
  if (command === "fork") {
    const code = await forkCommand(args);
    if (code !== null) return code;
  }
  if (command === "simulate") {
    const code = simulateCommand(args);
    if (code !== null) return code;
  }
  if (command === "report") {
    const code = reportCommand(args);
    if (code !== null) return code;
  }
  if (id !== undefined && args.length <= 2 && isProfile(profile)) {
    if (command === "run") return steps(id, profile, Object.keys(STEPS));
    if (Object.hasOwn(STEPS, command)) return steps(id, profile, [command]);
  }
  console.error(USAGE);
  return 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
