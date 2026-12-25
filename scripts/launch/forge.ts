// How the launch tools start forge: with folders of their own, a clean environment, and an RPC URL that nobody sees.
import { join } from "node:path";
import type { Address, Hex } from "viem";
import { CHAIN_ID, RPC } from "./chain.ts";
import type { Script } from "./hashes.ts";
import { CONTRACTS_DIR } from "./predict.ts";
import { clean } from "./terminal.ts";

/** `local`: a rehearsal on an anvil node of this computer. */
export type Mode = "live" | "local";

/** Rehearsals and live runs share no folder. `plain` is the build without library addresses, `linked` the one that is sent. */
export const buildFolder = (mode: Mode, build: "plain" | "linked"): string =>
  join(CONTRACTS_DIR, "out/launch", mode, build);
export const broadcastFolder = (mode: Mode): string => join(CONTRACTS_DIR, "broadcast", mode);
const folders = (mode: Mode, build: "plain" | "linked") => ({
  FOUNDRY_OUT: `out/launch/${mode}/${build}`,
  FOUNDRY_CACHE_PATH: `cache/launch/${mode}/${build}`,
  FOUNDRY_BROADCAST: `broadcast/${mode}`,
});

/** What would change forge's settings behind the back of foundry.toml; null when there is nothing. */
export function environmentProblem(
  env: Record<string, string | undefined>,
  hasDotEnv: boolean,
): string | null {
  const names = Object.keys(env).filter((name) => /^(FOUNDRY|DAPP)_/i.test(name));
  if (names.length)
    return `unset ${names.sort().join(", ")}: forge would build with other settings`;
  return hasDotEnv ? "remove contracts/.env: forge reads its settings from it" : null;
}

/** What forge and a wallet's driver need from the system. Everything else stays out, and so do other people's secrets. */
const PASSED = new Set(
  (
    "PATH HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA SYSTEMROOT SYSTEMDRIVE WINDIR COMSPEC " +
    "PATHEXT TEMP TMP TMPDIR TERM LANG LC_ALL XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME"
  ).split(" "),
);
export const cleanEnvironment = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        PASSED.has(entry[0].toUpperCase()) && entry[1] !== undefined,
    ),
  );

/** Copies a stream line by line without the RPC URL. */
export async function copyLines(
  stream: ReadableStream<Uint8Array>,
  url: string,
  print: (line: string) => void,
): Promise<void> {
  const { host, pathname, search } = new URL(url);
  const secrets = [url, `${host}${pathname}${search}`, pathname.length > 1 ? pathname : ""];
  const shown = (line: string) =>
    secrets.filter(Boolean).reduce((text, s) => text.replaceAll(s, "<rpc>"), clean(line));
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) print(shown(line));
  }
  if (rest) print(shown(rest));
}

type Print = (line: string) => void;
/**
 * Lines of forge that a person must not see among ours: after a simulation it says to add --broadcast to the command, and
 * that would send without a single check of deploy.ts.
 */
export const isMisleading = (line: string): boolean => line.startsWith("SIMULATION COMPLETE.");
const forge = (args: string[], env: Record<string, string>, url: string, print: Print) =>
  start("forge", args, env, url, print);
/** Runs a tool of Foundry's, in contracts/. */
async function start(
  tool: "forge" | "cast",
  args: string[],
  env: Record<string, string>,
  url: string,
  printed: Print,
): Promise<boolean> {
  const print = (line: string) => {
    if (!isMisleading(line)) printed(line);
  };
  // Without the linter: its notes would bury the summary that has to be read before the phrase is typed.
  const p = Bun.spawn([tool, ...args], {
    cwd: CONTRACTS_DIR,
    env: {
      ...cleanEnvironment(process.env),
      ...env,
      ...{ [RPC]: url, FOUNDRY_LINT_LINT_ON_BUILD: "false" },
    },
    stdin: "inherit", // a keystore's password
    stdout: "pipe",
    stderr: "pipe",
  });
  await Promise.all([copyLines(p.stdout, url, print), copyLines(p.stderr, url, print)]);
  return (await p.exited) === 0;
}

/** Builds the two scripts and what they deploy, without library addresses, to compare with the committed code hashes. */
export async function buildPlain(mode: Mode, url: string, print: Print): Promise<void> {
  // The last one is never deployed: it runs the others on the real chain in one read-only call (live.ts).
  const paths = [
    ...["script/DeployMainnet.s.sol", "script/DeployStaking.s.sol", "script/LiveProbe.sol"],
  ];
  if (!(await forge(["build", ...paths], folders(mode, "plain"), url, print)))
    throw new Error("the contracts do not build");
}

export type ScriptRun = {
  mode: Mode;
  script: Script;
  sender: Address;
  libraries: { PriorMath: Address; MarketSettlement: Address };
  manifestHash: Hex;
  url: string;
};
/**
 * Runs a deploy script from step `from` on. Without a signer it only simulates. Forge's own --resume is never used: it sends
 * saved transactions, simulated ones too, without running the script and its checks again.
 */
export function runScript(
  run: ScriptRun,
  from: number,
  signer: readonly string[] | null,
  print: Print,
): Promise<boolean> {
  const { mode, script, sender, libraries } = run;
  const args = [
    "script",
    `script/${script}.s.sol:${script}`,
    ...["--sender", sender],
    ...["--libraries", `src/lib/PriorMath.sol:PriorMath:${libraries.PriorMath}`],
    ...[
      "--libraries",
      `src/lib/MarketSettlement.sol:MarketSettlement:${libraries.MarketSettlement}`,
    ],
  ];
  // --slow: the next transaction goes out only after the last one has succeeded, since each builds on the ones before.
  // --skip-simulation: the node estimates each one's gas. It knows the chain's own rules, forge's simulation may not, and a
  // transaction that runs out of gas uses up its nonce for good. The script and its checks run all the same.
  if (signer) args.push("--broadcast", "--slow", "--skip-simulation", ...signer);
  const env = {
    ...folders(mode, "linked"),
    LAUNCH_MANIFEST_HASH: run.manifestHash,
    LAUNCH_FROM_NONCE: String(from),
    // The RPC of the script: in the environment, so that its URL is on no command line.
    FOUNDRY_ETH_RPC_URL: run.url,
  };
  return forge(args, env, run.url, print);
}

/**
 * Sends one call with the same signers as a deploy. `cast` asks the node for what it needs and simulates nothing by itself:
 * Base's stock tokens are a part of the chain's software, which forge cannot run. A node of another chain refuses the
 * transaction, whose signature names this one.
 */
export function castSend(
  call: { to: Address; signature: string; args: readonly string[]; from: Address; gas: bigint },
  signer: readonly string[],
  url: string,
  print: Print,
): Promise<boolean> {
  const { to, signature, args, from, gas } = call;
  // For one transaction cast calls this option by another name than forge.
  const own = signer.map((arg) =>
    arg === "--mnemonic-derivation-paths" ? "--mnemonic-derivation-path" : arg,
  );
  return start(
    "cast",
    [
      ...["send", "--chain", String(CHAIN_ID), "--from", from, "--gas-limit", String(gas), ...own],
      ...[to, signature, ...args],
    ],
    { ETH_RPC_URL: url },
    url,
    print,
  );
}

/**
 * Runs one of the checks in contracts/test/fork against the chain. True only when every test in it ran and passed: a test
 * that skips has checked nothing, unless `maySkip` says that one is allowed to. When all is well one line says so; when it
 * is not, everything that forge has said is shown.
 */
export async function forgeTest(
  path: string,
  recordFile: string,
  url: string,
  env: Record<string, string>,
  print: Print,
  { only, maySkip = false }: { only?: string | undefined; maySkip?: boolean } = {},
): Promise<boolean> {
  const lines: string[] = [];
  print("checking on a copy of the chain ...");
  const ended = await forge(
    ["test", "--match-path", path, ...(only ? ["--match-test", only] : []), "-vv"],
    { ...env, DEPLOYMENT_FILE: recordFile, REQUIRE_DEPLOYMENT: "true" },
    url,
    (line) => lines.push(line),
  );
  const { passed, skipped } = testResult(lines);
  if (ended && passed > 0 && (skipped.length === 0 || maySkip)) {
    print(
      `${passed} checks of the chain passed${skipped.map((why) => `; not checked: ${why}`).join("")}`,
    );
    return true;
  }
  for (const line of lines) print(line);
  return false;
}
/** How many tests passed, and why others were skipped. Zero when one failed or forge said nothing of it. */
export function testResult(lines: readonly string[]): { passed: number; skipped: string[] } {
  const total = lines
    .map((l) => /: (\d+) tests? passed, 0 failed, (\d+) skipped/.exec(l))
    .find(Boolean);
  const skipped = lines.flatMap(
    (l) => /^\[SKIP(?:: (.*))?\] /.exec(l)?.[1] ?? (l.startsWith("[SKIP") ? "a test" : []),
  );
  if (!total || Number(total[2]) !== skipped.length) return { passed: 0, skipped };
  return { passed: Number(total[1]), skipped };
}
