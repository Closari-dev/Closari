/** The commit a service runs (status page, spec §8.9): CLOSARI_BUILD, else git, else "unknown". */
export function buildId(env: Record<string, string | undefined> = process.env): string {
  if (env.CLOSARI_BUILD) return env.CLOSARI_BUILD;
  try {
    const r = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], { cwd: import.meta.dir });
    if (r.exitCode === 0) return r.stdout.toString().trim();
  } catch {
    // no git on the host
  }
  return "unknown";
}
