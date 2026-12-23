// The licence of the contracts, and the proof that putting it into the sources changed nothing else (M8 spec D50).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { CONTRACTS_DIR } from "./predict.ts";

const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sourcesIn = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith(".sol"))
    .map((f) => join(f.parentPath, f.name));

/** The licence that each Solidity file of ours names in its first line, by its path under contracts/. */
export const licenceHeaders = (): Map<string, string | null> =>
  new Map(
    ["src", "script", "test"]
      .flatMap((folder) => sourcesIn(join(CONTRACTS_DIR, folder)))
      .map((path) => [
        relative(CONTRACTS_DIR, path).replaceAll("\\", "/"),
        /^\/\/ SPDX-License-Identifier: (\S+)\n/.exec(read(path))?.[1] ?? null,
      ]),
  );
export const licenceText = (): string => read(join(CONTRACTS_DIR, "../LICENSE"));

/** What is wrong with the licence `spdx`; null when nothing is. Third-party code keeps its own. */
export function licenceProblem(
  spdx: string,
  headers: ReadonlyMap<string, string | null>,
  text: string,
): string | null {
  const others = [...headers].filter(([f, h]) => h !== spdx && !f.startsWith("src/vendor/"));
  const [file, header] = others[0] ?? [];
  if (file)
    return `${others.length} files do not say ${spdx}, such as contracts/${file} (${header})`;
  return text.includes("REPLACE") ? "LICENSE has a term that is still open (REPLACE)" : null;
}

/** `reviewedTree` is git's name for contracts/src as it was reviewed, `tree` the one with the licence in it. They are the same
 *  since the sources changed with the licence already in them. `history` names every frozen tree and why it was made. */
export type Frozen = {
  tree: string;
  reviewedTree: string;
  sourcesSha256: string;
  history: { tree: string; date: string; reason: string }[];
};
export const readFrozen = (): Frozen =>
  JSON.parse(read(join(CONTRACTS_DIR, "deployments/frozen-sources.json"))) as Frozen;
/** One hash of contracts/src without the first line of each file, which names the licence. */
export function sourcesHash(): string {
  const src = join(CONTRACTS_DIR, "src");
  const lines = sourcesIn(src)
    .map((path) => [relative(src, path).replaceAll("\\", "/"), read(path)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, text]) => `${name}\0${sha256(text.slice(text.indexOf("\n") + 1))}\n`);
  return sha256(lines.join(""));
}
