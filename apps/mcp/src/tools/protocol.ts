import { poolCopy } from "@closari/core";
import { z } from "zod";
import { DEPOSIT_ON_SITE, GEO_OPEN_NOTE, NEXT_STEPS } from "../copy.ts";
import { defineTool, READ, WRITE } from "./define.ts";

const none = z.object({});

export const getPool = defineTool({
  name: "closari_get_pool",
  input: none,
  annotations: READ,
  async run({ api }) {
    const r = await api.pool();
    // Read from the chain by the API. An API without the field, or a failed read, gives no number.
    const t = (r.data as { timelock?: { minDelaySeconds?: unknown } | null }).timelock;
    const delay = typeof t?.minDelaySeconds === "number" ? t.minDelaySeconds : null;
    const summary = `House pool state. ${poolCopy.POOL_FUNDING} ${DEPOSIT_ON_SITE} ${poolCopy.LOSE_ALL} ${poolCopy.SIMULATION} ${poolCopy.delayText(delay)} ${poolCopy.CONTRACT_REVIEW}`;
    return { summary, data: r.data, meta: r.meta };
  },
});

export const getStatus = defineTool({
  name: "closari_get_status",
  input: none,
  annotations: READ,
  async run({ api }) {
    const r = await api.status();
    const rl = r.data.relay;
    const relay = rl
      ? ` Relay ${rl.enabled ? "enabled" : "disabled"}${rl.paused ? ", paused" : ""}; max gas per trade ${rl.caps?.maxGasPerTrade ?? "not set"}.`
      : "";
    return { summary: `Closari status.${relay}`, data: r.data, meta: r.meta };
  },
});

export const getStats = defineTool({
  name: "closari_get_stats",
  input: none,
  annotations: READ,
  async run({ api }) {
    const r = await api.stats();
    return { summary: "Closari launch metrics.", data: r.data, meta: r.meta };
  },
});

export const checkAccess = defineTool({
  name: "closari_check_access",
  input: none,
  annotations: READ,
  async run({ api }) {
    const r = await api.geo();
    const g = r.data;
    const summary = g.blocked
      ? `New positions are refused ${g.reason === "noCountry" ? "because this caller's country could not be determined" : "for this caller's jurisdiction"} (geofence mode ${g.mode}). ${GEO_OPEN_NOTE}`
      : `New positions are open for this caller (geofence mode ${g.mode}).`;
    return { summary, data: g, meta: r.meta };
  },
});

export const createApiKey = defineTool({
  name: "closari_create_api_key",
  input: none,
  annotations: WRITE,
  async run({ api }) {
    const r = await api.createKey();
    return {
      summary: "New API key created. It is shown once.",
      data: r.data,
      meta: r.meta,
      nextSteps: [NEXT_STEPS.apiKey],
    };
  },
});
