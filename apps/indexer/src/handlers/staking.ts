import { schema } from "@closari/db";
import type { Handler } from "./index.ts";
import { argsOf, base, json } from "./util.ts";

const stakingEvent = (kind: string, withAccount: boolean): Handler => ({
  async apply(ev, pc, tx) {
    const a = argsOf(ev);
    await tx
      .insert(schema.stakingEvents)
      .values({
        ...base(ev, pc),
        kind,
        account: withAccount ? a.addr("account") : null,
        amount: withAccount ? a.big("amount") : null,
        args: json(ev.args),
      })
      .onConflictDoNothing();
  },
});

export const STAKING_HANDLERS: Record<string, Handler> = {
  "staking.Staked": stakingEvent("Staked", true),
  "staking.Unstaked": stakingEvent("Unstaked", true),
  "staking.TiersSet": stakingEvent("TiersSet", false),
};
