import { schema } from "@closari/db";
import { type Address, getAddress, toFunctionSelector } from "viem";
import type { DeriveStep, PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import { argsOf, base } from "../handlers/util.ts";

const SETTLE = toFunctionSelector("settleMarkets(address,uint32,uint256,uint256)");
const MARKS = new Set([
  "factory.DayListed",
  "oracle.CloseSettled",
  "oracle.DayFinal",
  "market.Resolved",
  "market.Voided",
]);
const marks = (e: Decoded) => MARKS.has(`${e.contract}.${e.name}`);

type Action = { action: string; token?: Address; dayId?: number; market?: Address };

function actionOf(
  e: Decoded,
  page: Decoded[],
  seen: Set<string>,
  to: Address | null,
  input: string,
  oracle: Address,
): Action | null {
  const a = argsOf(e);
  switch (`${e.contract}.${e.name}`) {
    case "factory.DayListed":
      return { action: "listDay", token: a.addr("token"), dayId: a.num("dayId") };
    case "oracle.CloseSettled":
      return { action: "settleClose", token: a.addr("token"), dayId: a.num("dayId") };
    case "oracle.DayFinal":
      // settleClose's DayFinal is counted with the CloseSettled of the same transaction and (token, day); a DayFinal
      // without one is voidExpired.
      if (
        page.some(
          (x) =>
            x.tx === e.tx &&
            x.contract === "oracle" &&
            x.name === "CloseSettled" &&
            argsOf(x).addr("token") === a.addr("token") &&
            argsOf(x).num("dayId") === a.num("dayId"),
        )
      )
        return null;
      return { action: "voidExpired", token: a.addr("token"), dayId: a.num("dayId") };
    default:
      if (seen.has(e.tx) || !to || getAddress(to) !== oracle || !input.startsWith(SETTLE))
        return null;
      seen.add(e.tx);
      return { action: "settleMarkets", market: e.address };
  }
}

/** D6: settlement_actions from oracle, factory and market events, with the transaction's sender and gas used. */
export const actionsStep: DeriveStep = {
  name: "actions",
  async prefetch(pc: PageCtx, events: Decoded[]) {
    for (const e of events.filter(marks)) {
      await pc.reader.tx(e.tx);
      await pc.reader.receipt(e.tx);
    }
  },
  async apply(tx, pc, events) {
    const seen = new Set<string>();
    for (const e of events.filter(marks)) {
      const t = await pc.reader.tx(e.tx);
      const act = actionOf(e, events, seen, t.to, t.input, getAddress(pc.ix.contracts.oracle));
      if (!act) continue;
      const meta = act.market ? pc.ix.known.markets.get(act.market) : null;
      await tx
        .insert(schema.settlementActions)
        .values({
          ...base(e, pc),
          action: act.action,
          token: act.token ?? meta?.token ?? null,
          dayId: act.dayId ?? meta?.dayId ?? null,
          market: act.market ?? null,
          sender: t.from,
          gasUsed: Number((await pc.reader.receipt(e.tx)).gasUsed),
        })
        .onConflictDoNothing();
    }
  },
};
