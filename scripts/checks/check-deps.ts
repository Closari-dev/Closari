// Fails if a submodule commit, a vendored file, a Solidity npm dependency, a TypeScript dependency of the services, or
// a container image drifts from DEPENDENCIES.lock.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
type Lock = {
  submodules: Record<string, { commit: string }>;
  vendored: Record<string, { sha256: string }>;
  npm: Record<string, string>;
  ts?: Record<string, string>;
  images?: Record<string, { ref: string; files: string[] }>;
};
/** Workspaces whose every external dependency must be in the lock's `ts` section (M5a). */
export const STRICT_WORKSPACES = [
  "packages/service",
  "packages/db",
  "apps/indexer",
  "apps/api",
  "apps/site",
  "apps/mcp",
  "apps/replay",
  "apps/testnet",
];

export type PkgDeps = { path: string; deps: Record<string, string>; strict: boolean };

export function tsDepErrors(
  lock: Record<string, string>,
  pkgs: PkgDeps[],
  installed: (name: string) => string | undefined,
): string[] {
  const errors: string[] = [];
  const used = new Set<string>();
  for (const p of pkgs) {
    for (const [name, version] of Object.entries(p.deps)) {
      if (version.startsWith("workspace:")) continue;
      const want = lock[name];
      if (want === undefined) {
        if (p.strict) errors.push(`${p.path}: ${name} is not in DEPENDENCIES.lock`);
        continue;
      }
      used.add(name);
      if (version !== want) errors.push(`${p.path}: ${name} is ${version}, lock has ${want}`);
    }
  }
  for (const name of used) {
    const got = installed(name);
    if (got !== lock[name])
      errors.push(`${name}: installed ${got ?? "nothing"}, lock has ${lock[name]}`);
  }
  return errors;
}

export function imageErrors(
  images: Record<string, { ref: string; files: string[] }>,
  read: (file: string) => string | undefined,
): string[] {
  const errors: string[] = [];
  for (const [name, { ref, files }] of Object.entries(images)) {
    const repo = ref.slice(0, ref.indexOf(":"));
    for (const f of files) {
      const text = read(f);
      if (text === undefined) {
        errors.push(`${f}: file is missing`);
        continue;
      }
      if (!text.includes(ref)) errors.push(`${f}: ${name} (${ref}) is missing`);
      const esc = repo.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      for (const m of text.matchAll(new RegExp(`${esc}:[^\\s"']+`, "g")))
        if (m[0] !== ref) errors.push(`${f}: unpinned ${repo} reference ${m[0]}`);
    }
  }
  return errors;
}

/** The root package (what scripts/ import) and every workspace. */
export function workspacePackages(): PkgDeps[] {
  const out: PkgDeps[] = [];
  const add = (path: string, strict: boolean) => {
    const p = join(ROOT, path);
    if (!existsSync(p)) return;
    const j = JSON.parse(readFileSync(p, "utf8"));
    out.push({ path, deps: { ...(j.dependencies ?? {}), ...(j.devDependencies ?? {}) }, strict });
  };
  add("package.json", false);
  for (const dir of ["apps", "packages"])
    for (const name of readdirSync(join(ROOT, dir)))
      add(`${dir}/${name}/package.json`, STRICT_WORKSPACES.includes(`${dir}/${name}`));
  return out;
}

if (import.meta.main) {
  const lock = JSON.parse(readFileSync(join(ROOT, "DEPENDENCIES.lock"), "utf8")) as Lock;
  const errors: string[] = [];

  for (const [path, { commit }] of Object.entries(lock.submodules)) {
    const out = Bun.spawnSync(["git", "-C", ROOT, "ls-tree", "HEAD", path])
      .stdout.toString()
      .trim();
    const actual = out.split(/\s+/)[2];
    if (actual !== commit)
      errors.push(`submodule ${path}: tree has ${actual ?? "nothing"}, lock has ${commit}`);
  }

  for (const [path, { sha256 }] of Object.entries(lock.vendored)) {
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(readFileSync(join(ROOT, path)));
    const actual = hasher.digest("hex");
    if (actual !== sha256) errors.push(`vendored ${path}: sha256 ${actual}, lock has ${sha256}`);
  }

  const contractsPkg = JSON.parse(readFileSync(join(ROOT, "contracts", "package.json"), "utf8"));
  for (const [name, version] of Object.entries(lock.npm)) {
    const declared = contractsPkg.devDependencies?.[name];
    if (declared !== version)
      errors.push(`npm ${name}: contracts/package.json has ${declared}, lock has ${version}`);
    const installed = JSON.parse(
      readFileSync(join(ROOT, "node_modules", name, "package.json"), "utf8"),
    ).version;
    if (installed !== version)
      errors.push(`npm ${name}: installed ${installed}, lock has ${version}`);
  }

  const installedVersion = (name: string) => {
    const p = join(ROOT, "node_modules", name, "package.json");
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")).version as string) : undefined;
  };
  errors.push(...tsDepErrors(lock.ts ?? {}, workspacePackages(), installedVersion));
  errors.push(
    ...imageErrors(lock.images ?? {}, (f) =>
      existsSync(join(ROOT, f)) ? readFileSync(join(ROOT, f), "utf8") : undefined,
    ),
  );

  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log("dependencies match DEPENDENCIES.lock");
}
