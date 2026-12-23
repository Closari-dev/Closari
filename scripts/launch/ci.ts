// Did GitHub's CI accept exactly this commit? A build that differs from the lockfile's could be written into
// code-hashes.json and committed; only CI, on another computer, would notice. So a live broadcast asks CI.
//
// The repository is public: GitHub answers without a login. When it answers too many calls from this address, GitHub's own
// `gh` is asked, with whatever login it has. No token is read or printed here.
import { join } from "node:path";
import { CONTRACTS_DIR } from "./predict.ts";

const WORKFLOW = "ci.yml";

export type WorkflowRun = {
  head_sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_number: number;
  head_repository: { id: number } | null;
};

/** `owner/name` of a GitHub remote, in any of git's spellings; null for another host. */
export const repositoryOf = (remote: string): string | null =>
  /github\.com[^/:]*[/:]([\w.-]+\/[\w.-]+?)(\.git)?\/?$/.exec(remote.trim())?.[1] ?? null;

/**
 * What keeps this commit from being deployed, from the runs that GitHub lists for it; null when CI has accepted it.
 * `repository` is GitHub's number for it, which stays when the repository gets another name or owner.
 */
export function runsProblem(
  runs: readonly WorkflowRun[],
  commit: string,
  repository: number,
): string | null {
  const own = runs
    .filter(
      (r) => r.head_sha === commit && r.event === "push" && r.head_repository?.id === repository,
    )
    .sort((a, b) => b.run_number - a.run_number);
  const [last] = own;
  const short = commit.slice(0, 7);
  if (!last) return `CI has not run on ${short}: push it and wait for CI`;
  if (last.status !== "completed") return `CI is still running on ${short}: wait for it`;
  return last.conclusion === "success"
    ? null
    : `CI did not accept ${short}: it ended with ${last.conclusion}`;
}

export type Fetch = (url: string) => Promise<Response>;
/** Asks GitHub about the commit. Anything that cannot be read is a problem, never a pass. */
export async function ciProblem(
  remote: string,
  commit: string,
  get: Fetch = (url) => fetch(url, { signal: AbortSignal.timeout(20_000) }),
  viaGh: (path: string) => string | null = askGh,
): Promise<string | null> {
  const name = repositoryOf(remote);
  if (!name) return "the remote `origin` is not on GitHub, so CI's verdict cannot be read";
  const read = async (path: string): Promise<unknown> => {
    try {
      const response = await get(`https://api.github.com/${path}`);
      if (response.ok) return await response.json();
    } catch {}
    try {
      const text = viaGh(path);
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };
  const unread =
    "CI's verdict on this commit cannot be read from GitHub: try again in some minutes";
  // An old name of the repository leads to the same number.
  const repository = (await read(`repos/${name}`)) as { id?: unknown } | null;
  if (typeof repository?.id !== "number") return unread;
  const answer = (await read(
    `repositories/${repository.id}/actions/workflows/${WORKFLOW}/runs?head_sha=${commit}&per_page=50`,
  )) as { workflow_runs?: WorkflowRun[] } | null;
  const runs = answer?.workflow_runs;
  return Array.isArray(runs) ? runsProblem(runs, commit, repository.id) : unread;
}

function askGh(path: string): string | null {
  try {
    const p = Bun.spawnSync(["gh", "api", path], {
      cwd: join(CONTRACTS_DIR, ".."),
      stderr: "ignore",
    });
    return p.exitCode === 0 ? p.stdout.toString() : null;
  } catch {
    return null; // gh is not installed
  }
}
