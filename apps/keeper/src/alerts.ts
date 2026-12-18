import { type Logger, stringifyLine } from "./log.ts";

export type AlertSink = {
  /** Logs at error and posts to the webhook. A key fires at most once an hour, or once ever with `once`. Returns
   *  whether it fired. */
  raise(
    key: string,
    msg: string,
    fields?: Record<string, unknown>,
    opts?: { once?: boolean },
  ): boolean;
  sent: { key: string; msg: string }[];
};

const HOUR = 3_600;

export function createAlerts(opts: {
  log: Logger;
  webhookUrl?: string;
  fetch?: typeof fetch;
  clock?: () => number;
}): AlertSink {
  const last = new Map<string, number>();
  const onceSeen = new Set<string>();
  const fetchFn = opts.fetch ?? fetch;
  const clock = opts.clock ?? (() => Math.floor(Date.now() / 1000));
  const sent: { key: string; msg: string }[] = [];
  return {
    sent,
    raise(key, msg, fields = {}, o = {}) {
      const now = clock();
      if (o.once) {
        if (onceSeen.has(key)) return false;
        onceSeen.add(key);
      } else {
        const prev = last.get(key);
        if (prev !== undefined && now - prev < HOUR) return false;
        last.set(key, now);
      }
      sent.push({ key, msg });
      opts.log("error", msg, { alert: key, ...fields });
      if (opts.webhookUrl) {
        fetchFn(opts.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stringifyLine({ alert: key, msg, ...fields }),
          signal: AbortSignal.timeout(5_000),
        }).catch((e: unknown) =>
          // The name only: a fetch error's message can hold the webhook URL, which is a secret.
          opts.log("warn", "alert webhook failed", {
            alert: key,
            error: e instanceof Error ? e.name : "unknown",
          }),
        );
      }
      return true;
    },
  };
}
