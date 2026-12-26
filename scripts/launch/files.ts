// Where the launch tools keep what they write. A rehearsal and the live chain share no file.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Kind } from "./batch.ts";
import type { Mode } from "./forge.ts";
import { CONTRACTS_DIR } from "./predict.ts";

export const DEPLOYED_PATH = join(CONTRACTS_DIR, "deployments/8453.json");
/** What a rehearsal writes: never the file that names the real contracts. */
export const LOCAL_DEPLOYED_PATH = join(CONTRACTS_DIR, "deployments/local/8453.json");
/** The proposals that a file of launch:batch has, beside the record of the deploy. */
export const notedPath = (recordPath: string): string =>
  recordPath.replace(/\.json$/, "-proposals.json");

/** Folders under contracts/ for the multisigs' files. */
export const FILES = {
  live: "launch",
  local: "launch-rehearsal",
} as const satisfies Record<Mode, string>;
/** In the title of every file of a rehearsal. */
export const REHEARSAL = "REHEARSAL";

/** Every step of launch:batch. True when it has a second file, which executes the proposal of the one before. */
const STEPS: Readonly<Record<Kind["name"], boolean>> = {
  setup: false,
  "final-delay": true,
  "full-fee": true,
  "test-deposit": false,
  "test-withdrawal": false,
  fund: false,
  book: false,
  bounties: false,
  pause: false,
  resume: false,
  tiers: true,
  budgets: true,
  correct: true,
  "deposit-cap": true,
  "close-deposits": false,
  cancel: false,
  "top-up": false,
  withdraw: false,
  skip: false,
  "skip-next": false,
  "guardian-start": false,
  registry: true,
  unskip: false,
  void: false,
};
/** The title of launch:batch --try. */
export const TRY_TITLE = "Closari try";
export const titleOf = (
  step: Kind["name"],
  { isRehearsal = false, executes = false }: { isRehearsal?: boolean; executes?: boolean } = {},
): string => `${isRehearsal ? `${REHEARSAL} ` : ""}Closari ${step}${executes ? " execute" : ""}`;
const titles = (isRehearsal: boolean): Set<string> =>
  new Set(
    (Object.keys(STEPS) as Kind["name"][]).flatMap((step) =>
      (STEPS[step] ? [false, true] : [false]).map((executes) =>
        titleOf(step, { isRehearsal, executes }),
      ),
    ),
  );
/** Every title that a file can have. Safe's checksum leaves the title out, so anybody can change it: no other is printed. */
export const TITLES: Readonly<Record<Mode, ReadonlySet<string>>> = {
  live: titles(false).add(TRY_TITLE),
  local: titles(true),
};

/** The files in the folder of the real ones that are a rehearsal's or not launch:batch's: somebody could sign one. */
export function misplacedFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .filter((name) => {
      const file = JSON.parse(readFileSync(join(folder, name), "utf8"));
      return file?.meta !== undefined && !TITLES.live.has(file.meta?.name);
    });
}
