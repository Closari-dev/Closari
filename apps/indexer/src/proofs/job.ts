import { toAddress } from "@closari/db";
import { safeErrorText } from "@closari/service";
import { sql as dsql } from "drizzle-orm";
import type { IndexerCtx, Job } from "../context.ts";
import { buildBundle } from "./bundle.ts";

/** Each tick: bundles for final closes without one, and for days whose markets became final after the build. One
 *  failing day does not hold back the others; the first failure is rethrown so the loop counts it. */
export const bundleJob: Job = {
  name: "bundles",
  everyMs: 0,
  async run(ix: IndexerCtx) {
    const due = (await ix.db.execute(dsql`
      select s.token, s.day_id from settlements s
      left join proof_bundles b on b.token = s.token and b.day_id = s.day_id
      where s.kind = 0 and s.final and (
        b.token is null or exists (
          select 1 from markets m where m.token = s.token and m.day_id = s.day_id
          and m.final_block is not null and m.final_block > b.built_block))
      order by s.day_id, s.token limit 20`)) as unknown as { token: Buffer; day_id: number }[];
    let failure: unknown;
    for (const r of due) {
      try {
        await buildBundle(ix, toAddress(r.token), r.day_id);
      } catch (e) {
        ix.log("error", "bundle build failed", { day: r.day_id, error: safeErrorText(e) });
        failure ??= e;
      }
    }
    if (failure !== undefined) throw failure;
  },
};
