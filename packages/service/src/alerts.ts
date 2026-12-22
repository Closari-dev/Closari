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
  /** The condition behind a raised key has ended: logs that at info (no webhook post) and forgets when the key last
   *  fired, so that the next raise fires at once. Nothing for a key that is not raised, or was raised with `once`. */
  resolve(key: string, fields?: Record<string, unknown>): void;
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
    resolve(key, fields = {}) {
      if (last.delete(key)) opts.log("info", "alert resolved", { alert: key, ...fields });
    },
  };
}

export type Severity = "info" | "warn" | "critical";
export type AlertSource = "indexer" | "monitor" | "api";
export type AlertRow = {
  key: string;
  code: string;
  severity: Severity;
  source: AlertSource;
  msg: string;
  detail: Record<string, unknown>;
};
/** Persistence for alerts (the `alerts` table, spec D27). */
export type AlertStore = {
  upsert(a: AlertRow): Promise<void>;
  resolve(key: string): Promise<void>;
  open(source: AlertSource): Promise<string[]>;
};

/** The sink (log line, webhook at most once per key per hour) plus the optional store. A store failure is logged by
 *  name and never stops the alert from reaching the log. */
export class AlertBook {
  constructor(
    readonly sink: AlertSink,
    readonly store: AlertStore | null,
    readonly source: AlertSource,
    private readonly log: Logger,
  ) {}

  async raise(
    code: string,
    key: string,
    severity: Severity,
    msg: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      await this.store?.upsert({ key, code, severity, source: this.source, msg, detail });
    } catch (e) {
      this.log("warn", "alert store failed", {
        alert: key,
        error: e instanceof Error ? e.name : "unknown",
      });
    }
    this.sink.raise(key, msg, { code, severity, ...detail });
  }

  async clear(key: string): Promise<void> {
    await this.store?.resolve(key);
  }

  /** Resolves this source's open alerts whose key starts with `prefix` and is not in `active`. */
  async settle(prefix: string, active: ReadonlySet<string>): Promise<void> {
    if (!this.store) return;
    for (const k of await this.store.open(this.source))
      if (k.startsWith(prefix) && !active.has(k)) await this.store.resolve(k);
  }
}
