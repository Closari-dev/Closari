import { McpServer } from "@modelcontextprotocol/server";
import { SERVER_INSTRUCTIONS } from "./copy.ts";
import { refuseApi } from "./mode.ts";
import { registerTool, type ToolDef, type ToolDeps } from "./tools/define.ts";
import { ALL_TOOLS } from "./tools/index.ts";

export const SERVER_NAME = "closari";
export const SERVER_VERSION = "0.0.0";

/** One McpServer with every tool. Built once per stdio connection, or once per HTTP request (stateless). In recovery
 *  mode the tools get an API client that refuses every call (D32): a tool without a chain path gives
 *  RECOVERY_UNSUPPORTED and the API is never called. */
// biome-ignore lint/suspicious/noExplicitAny: each tool has its own input schema
export function createServer(deps: ToolDeps, tools: ToolDef<any>[] = ALL_TOOLS): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  const d = deps.cfg.mode === "recovery" ? { ...deps, api: refuseApi(deps.api) } : deps;
  for (const t of tools) registerTool(server, d, t);
  return server;
}
