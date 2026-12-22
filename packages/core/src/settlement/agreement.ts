// Whether two verifications of one settlement record agree (Chainlink settlement spec §11.5): the server's stored one,
// and a run in a browser or in the MCP server, which reads less of the chain than the indexer can.
export type VerificationView = { level: number; ok: boolean; recomputeOk: boolean | null };

/** Why they do not agree:
 *  - level: this run stopped below a level that the server reached and that this run can reach;
 *  - serverFailed: the server's failed check lies above the level this run can reach, so it was not repeated here;
 *  - recompute, ok: the recompute, or the checks as a whole, came out differently. */
export type VerificationDifference = "level" | "serverFailed" | "recompute" | "ok";

/** Null when they agree. `reach` is the highest level this run could get to with what it read: 1 on the record alone,
 *  2 when it read the feed. A higher level here than on the server agrees: this run read more, and both passed. */
export function verificationDifference(
  server: VerificationView,
  local: VerificationView,
  reach: 1 | 2,
): VerificationDifference | null {
  if (local.level < Math.min(server.level, reach)) return "level";
  if (!server.ok && local.ok && server.level >= reach) return "serverFailed";
  if (server.recomputeOk !== local.recomputeOk) return "recompute";
  return server.ok === local.ok ? null : "ok";
}
