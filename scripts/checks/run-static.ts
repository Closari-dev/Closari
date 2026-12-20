// Runs Slither and Wake from scratch in contracts/, then the triage gate (check-static.ts). The old reports are deleted
// first, so a failed run cannot leave a stale report for the gate to read. SLITHER and WAKE name the executables when
// they are not on PATH (Slither 0.11.6 and Wake 5.0.0 need separate virtualenvs: their eth-utils pins conflict).
// The command lines, the configs and Wake's environment are pinned in check-static.ts: this runner takes no arguments,
// refuses a command line other than the pinned one, and runs Wake with no WAKE_ variable and an empty config home.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  argsErrors,
  SLITHER_ARGS,
  slitherConfigErrors,
  WAKE_ARGS,
  wakeConfigErrors,
  wakeEnv,
} from "./check-static.ts";

const root = join(import.meta.dir, "..", "..");
const contracts = join(root, "contracts");
const slitherJson = join(contracts, "slither.json");
const wakeJson = join(contracts, ".wake", "detections.json");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function run(cmd: string[], env: Record<string, string | undefined>): number {
  console.log(`$ ${cmd.join(" ")}`);
  const r = Bun.spawnSync(cmd, { cwd: contracts, stdout: "inherit", stderr: "inherit", env });
  return r.exitCode ?? 1;
}

if (process.argv.length > 2)
  fail(
    `run-static takes no arguments (got: ${process.argv.slice(2).join(" ")}): the analyser flags are pinned`,
  );

const slitherArgs: string[] = [...SLITHER_ARGS];
const wakeArgs: string[] = [...WAKE_ARGS];
const pinned = [
  ...argsErrors("slither", slitherArgs),
  ...argsErrors("wake", wakeArgs),
  ...slitherConfigErrors(readFileSync(join(contracts, "slither.config.json"), "utf8")),
  ...wakeConfigErrors(readFileSync(join(contracts, "wake.toml"), "utf8")),
];
if (pinned.length) fail(pinned.join("\n"));

for (const p of [slitherJson, wakeJson]) rmSync(p, { force: true });

const slither = process.env.SLITHER ?? "slither";
const s = run([slither, ...slitherArgs], { ...process.env, PYTHONIOENCODING: "utf-8" });
if (s !== 0) fail(`slither stopped with exit code ${s}`);
if (!existsSync(slitherJson)) fail("slither wrote no slither.json");

// Wake: 0 = no detection, 3 = detections, 2 = solc reported a compile error (no report is written then).
const wake = process.env.WAKE ?? "wake";
const dropped = Object.keys(process.env).filter((k) => /^_*WAKE_/i.test(k));
if (dropped.length) console.log(`wake: not passing ${dropped.join(", ")}`);
const configHome = mkdtempSync(join(tmpdir(), "closari-wake-config-"));
let w: number;
try {
  w = run([wake, ...wakeArgs], wakeEnv(process.env, configHome));
} finally {
  rmSync(configHome, { recursive: true, force: true });
}
if (w === 2) fail("wake: the contracts did not compile (solc errors above)");
if (w !== 0 && w !== 3) fail(`wake stopped with exit code ${w}`);
if (!existsSync(wakeJson)) fail("wake wrote no .wake/detections.json");

const gate = Bun.spawnSync(
  ["bun", "run", join(import.meta.dir, "check-static.ts"), slitherJson, wakeJson],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
process.exit(gate.exitCode ?? 1);
