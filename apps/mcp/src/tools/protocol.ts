import { z } from "zod";
import { GEO_OPEN_NOTE, NEXT_STEPS } from "../copy.ts";
import { defineTool, READ, WRITE } from "./define.ts";

const none = z.object({});

export const getPool = defineTool({
  name: "closari_get_pool",
  input: none,
  annotations: READ,
  async run({ api }) {
    const r = await api.pool();
    return { summary: "House pool state.", data: r.data, meta: r.meta };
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
      ? `New positions are refused for this caller's jurisdiction (geofence mode ${g.mode}). ${GEO_OPEN_NOTE}`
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
