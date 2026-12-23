// Where the launch tools keep what they write. A rehearsal and the live chain share no file.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Mode } from "./forge.ts";
import { CONTRACTS_DIR } from "./predict.ts";

export const DEPLOYED_PATH = join(CONTRACTS_DIR, "deployments/4663.json");
/** What a rehearsal writes: never the file that names the real contracts. */
export const LOCAL_DEPLOYED_PATH = join(CONTRACTS_DIR, "deployments/local/4663.json");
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

/** The files of a rehearsal in a folder that is not theirs, where somebody could take one for a real one. */
export function misplacedRehearsals(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .filter((name) => {
      const file = JSON.parse(readFileSync(join(folder, name), "utf8"));
      return String(file?.meta?.name ?? "").includes(REHEARSAL);
    });
}
