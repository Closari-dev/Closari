// A sign of life for a service outside this host. Every alert comes from the host itself, so its end, or the end of the
// service that watches, would be silent. The outside service raises the alarm when the calls stop.
import type { EnvReader } from "./env.ts";
import type { Logger } from "./log.ts";

const EVERY_MS = 60_000;
const TIMEOUT_MS = 5_000;

/** HEARTBEAT_URL: optional, and a secret like the webhooks, because whoever knows it can feign the sign of life. */
export function heartbeatUrl(env: Pick<EnvReader, "str" | "problems">): string | undefined {
  const url = env.str("HEARTBEAT_URL");
  if (url === undefined) return undefined;
  if (URL.canParse(url)) {
    const { protocol, username, password } = new URL(url);
    if (protocol === "https:" && !username && !password) return url;
  }
  env.problems.push("HEARTBEAT_URL must be an https URL without a user");
  return undefined;
}

/** `beat(part)`: this part has completed a run. Once every part has since the last call, the address gets a plain GET,
 *  at most once a minute. Nobody waits for it, and whatever becomes of it, `beat` neither throws nor blocks. */
export function createHeartbeat<P extends string>(o: {
  url: string | undefined;
  parts: readonly P[];
  log: Logger;
  fetch?: typeof fetch;
  clock?: () => number;
}): (part: P) => void {
  const { url } = o;
  if (url === undefined) return () => {};
  const clock = o.clock ?? Date.now;
  const fetchFn = o.fetch ?? fetch;
  const alive = new Set<P>();
  let last = Number.NEGATIVE_INFINITY;
  let busy = false;
  let failing = false;

  const send = async (): Promise<void> => {
    let error: string | undefined;
    try {
      const r = await fetchFn(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!r.ok) error = `HTTP ${r.status}`;
      await r.body?.cancel();
    } catch (e) {
      // Its name alone: the message can hold the address.
      error ??= e instanceof Error ? e.name : "unknown";
    }
    if (error !== undefined && !failing) o.log("warn", "heartbeat failed", { error });
    if (error === undefined && failing) o.log("info", "heartbeat works again");
    failing = error !== undefined;
  };

  return (part) => {
    alive.add(part);
    if (busy || alive.size < o.parts.length || clock() - last < EVERY_MS) return;
    alive.clear();
    last = clock();
    busy = true;
    void send().finally(() => {
      busy = false;
    });
  };
}
