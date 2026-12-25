export type LiveUrls = { apiUrl: string; rpcUrl: string; fallbackRpcUrl?: string | null };
export function inlineScriptHashes(html: string): string[];
export function contentSecurityPolicy(
  live: LiveUrls | null,
  scriptHashes: string[],
  opts?: { meta: boolean },
): string;
export function securityHeaders(
  live: LiveUrls | null,
  scriptHashes: string[],
): Record<string, string>;
export function nginxHeaders(headers: Record<string, string>): string;
