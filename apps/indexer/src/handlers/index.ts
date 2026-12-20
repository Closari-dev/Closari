import type { Tx } from "@closari/db";
import type { PageCtx } from "../context.ts";
import type { Decoded } from "../decode.ts";
import { CONFIG_HANDLERS } from "./config.ts";
import { FACTORY_HANDLERS } from "./factory.ts";
import { MARKET_HANDLERS } from "./market.ts";
import { ORACLE_HANDLERS } from "./oracle.ts";
import { POOL_HANDLERS } from "./pool.ts";
import { ROUTER_HANDLERS } from "./router.ts";
import { STAKING_HANDLERS } from "./staking.ts";

export type Handler = {
  prefetch?: (ev: Decoded, pc: PageCtx) => Promise<void>;
  apply: (ev: Decoded, pc: PageCtx, tx: Tx) => Promise<void>;
};

/** Keyed `<contract>.<event>`. Every event of spec §4 has exactly one handler. */
export const HANDLERS: Record<string, Handler> = {
  ...CONFIG_HANDLERS,
  ...FACTORY_HANDLERS,
  ...MARKET_HANDLERS,
  ...ORACLE_HANDLERS,
  ...POOL_HANDLERS,
  ...ROUTER_HANDLERS,
  ...STAKING_HANDLERS,
};

export function handlerFor(ev: Decoded): Handler {
  const h = HANDLERS[`${ev.contract}.${ev.name}`];
  if (!h) throw new Error(`no handler for ${ev.contract}.${ev.name}`);
  return h;
}
