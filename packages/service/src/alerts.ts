import { ALERT_CODES, type AlertCode, type AlertSource, type Severity } from "./alert-codes.ts";
import type { EnvReader } from "./env.ts";
import { type Logger, stringifyLine } from "./log.ts";

type RaiseOptions = { once?: boolean };
export type AlertSink = {
  /** Logs at error (an info at info) and posts to the webhook of the code's severity. The key is `code:suffix`, or `code` alone. A key
   *  fires at most once an hour, or once ever with `once`. Returns whether it fired. */
  raise(
    code: AlertCode,
    suffix: string | null,
    msg: string,
    fields?: Record<string, unknown>,
    opts?: RaiseOptions,
  ): boolean;
  /** `raise` for a stored alert, whose key is given whole and need not start with its code. */
  raiseKey(
    code: AlertCode,
    key: string,
    msg: string,
    fields?: Record<string, unknown>,
    opts?: RaiseOptions,
  ): boolean;
  /** The condition behind a raised key has ended: logs that at info (no webhook post) and forgets when the key last
   *  fired, so that the next raise fires at once; a warn is still posted at most once an hour. Nothing for a key that is
   *  not raised, or was raised with `once`. */
  resolve(code: AlertCode, suffix: string | null, fields?: Record<string, unknown>): void;
  /** The latest alerts that fired, at most SENT_KEPT. */
  sent: { key: string; msg: string }[];
};

/** Where alerts are posted, by severity. `info` has no webhook. The URLs are secrets. */
export type AlertWebhooks = { critical?: string; warn?: string };

/** ALERT_WEBHOOK_URL_CRITICAL and ALERT_WEBHOOK_URL_WARN; ALERT_WEBHOOK_URL stands in for one that is not set. */
export function alertWebhooks(env: Pick<EnvReader, "str">): AlertWebhooks {
  const both = env.str("ALERT_WEBHOOK_URL");
  return {
    critical: env.str("ALERT_WEBHOOK_URL_CRITICAL") ?? both,
    warn: env.str("ALERT_WEBHOOK_URL_WARN") ?? both,
  };
}

const HOUR = 3_600;
/** The sink forgets a key after this long: far more than the days for which a check raises one with `once`. */
const FORGET = 30 * 86_400;
const SENT_KEPT = 1_000;
/** An alert whose posts all failed fires again when its check next raises it, this many seconds later or more. */
const LOST_RETRY = 60;
const keyOf = (code: AlertCode, suffix: string | null) =>
  suffix === null ? code : `${code}:${suffix}`;
/** The pauses before a failed post is tried again. A key posts once an hour, so one lost request must not be all that
 *  anybody hears: the timelock's delay is an hour too in the launch period. */
const POST_AGAIN_MS = [2_000, 10_000, 30_000] as const;
/** Discord refuses a message of more than 2,000 characters. */
const TEXT_MAX = 1_900;
/** The same alert for people: Slack shows a post's `text`, Discord its `content`, and each refuses a post without. */
function chatText(code: AlertCode, key: string, msg: string): string {
  const { severity, action } = ALERT_CODES[code];
  const rest = `\nWhat to do: ${action}\n(${key})`;
  const line = `${severity.toUpperCase()}: ${msg}`;
  const room = TEXT_MAX - rest.length;
  return `${line.length > room ? `${line.slice(0, room - 1)}…` : line}${rest}`;
}
/** All that is logged of a failed post or store call: its message can hold the webhook or the database URL. */
const errorName = (e: unknown) => (e instanceof Error ? e.name : "unknown");

export function createAlerts(opts: {
  log: Logger;
  webhooks?: AlertWebhooks;
  fetch?: typeof fetch;
  clock?: () => number;
  /** The pauses before a failed post is tried again (default POST_AGAIN_MS). */
  postAgainMs?: readonly number[];
}): AlertSink {
  const last = new Map<string, number>();
  const onceSeen = new Map<string, number>();
  /** When a post of the key last got through. */
  const posted = new Map<string, number>();
  /** When every try to post the key failed: it may fire again soon after, `once` or not. */
  const lost = new Map<string, number>();
  const fetchFn = opts.fetch ?? fetch;
  const clock = opts.clock ?? (() => Math.floor(Date.now() / 1000));
  const sent: { key: string; msg: string }[] = [];

  /** Nobody waits for it: a webhook that is slow or gone holds up no check and no transaction. */
  async function post(severity: Severity, key: string, body: Record<string, unknown>) {
    const url = severity === "info" ? undefined : opts.webhooks?.[severity];
    if (!url) return;
    // A warn that comes and goes is posted once an hour all the same; something critical is news every time.
    if (severity === "warn" && clock() - (posted.get(key) ?? Number.NEGATIVE_INFINITY) < HOUR)
      return;
    posted.set(key, clock());
    const pauses = opts.postAgainMs ?? POST_AGAIN_MS;
    for (let attempt = 1; ; attempt++) {
      let error: string;
      try {
        const r = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stringifyLine(body),
          signal: AbortSignal.timeout(5_000),
        });
        if (r.ok) {
          lost.delete(key);
          return;
        }
        error = `HTTP ${r.status}`;
      } catch (e) {
        error = errorName(e);
      }
      // A webhook that refuses its posts would otherwise hide every alert.
      opts.log("warn", "alert webhook failed", { alert: key, error, attempt });
      const pause = pauses[attempt - 1];
      if (pause === undefined) break;
      await new Promise<void>((next) => {
        setTimeout(next, pause).unref?.();
      });
    }
    posted.delete(key);
    lost.set(key, clock());
  }

  const sink: AlertSink = {
    sent,
    raise: (code, suffix, ...rest) => sink.raiseKey(code, keyOf(code, suffix), ...rest),
    raiseKey(code, key, msg, fields = {}, o = {}) {
      const now = clock();
      const failed = lost.get(key);
      const again = failed !== undefined && now - failed >= LOST_RETRY;
      if (again) lost.delete(key);
      if (o.once) {
        if (onceSeen.has(key) && !again) return false;
        onceSeen.set(key, now);
      } else {
        const prev = last.get(key);
        if (prev !== undefined && now - prev < HOUR && !again) return false;
        last.set(key, now);
      }
      for (const seen of [last, onceSeen, posted, lost])
        for (const [k, at] of seen) if (now - at > FORGET) seen.delete(k);
      sent.push({ key, msg });
      if (sent.length > SENT_KEPT) sent.shift();
      const { severity } = ALERT_CODES[code];
      opts.log(severity === "info" ? "info" : "error", msg, {
        alert: key,
        code,
        severity,
        ...fields,
      });
      const text = chatText(code, key, msg);
      void post(severity, key, { alert: key, code, severity, msg, ...fields, text, content: text });
      return true;
    },
    resolve(code, suffix, fields = {}) {
      const key = keyOf(code, suffix);
      if (last.delete(key)) opts.log("info", "alert resolved", { alert: key, ...fields });
    },
  };
  return sink;
}

export type AlertRow = {
  key: string;
  code: AlertCode;
  severity: Severity;
  source: AlertSource;
  msg: string;
  detail: Record<string, unknown>;
};
/** The row of a stored alert: its severity is the table's. */
export const alertRow = (
  source: AlertSource,
  a: { code: AlertCode; key: string; msg: string; detail?: Record<string, unknown> },
): AlertRow => ({
  key: a.key,
  code: a.code,
  severity: ALERT_CODES[a.code].severity,
  source,
  msg: a.msg,
  detail: a.detail ?? {},
});
/** Persistence for alerts (the `alerts` table, spec D27). */
export type AlertStore = {
  upsert(a: AlertRow): Promise<void>;
  resolve(key: string): Promise<void>;
  open(source: AlertSource): Promise<string[]>;
};

/** The sink (log line, webhook at most once per key per hour) plus the optional store. No method throws: a store
 *  failure is logged by name, and never stops an alert from reaching the log or the next one from being settled. */
export class AlertBook {
  constructor(
    readonly sink: AlertSink,
    readonly store: AlertStore | null,
    readonly source: AlertSource,
    private readonly log: Logger,
  ) {}

  async raise(
    code: AlertCode,
    key: string,
    msg: string,
    detail: Record<string, unknown> = {},
  ): Promise<void> {
    await this.stored(key, (s) => s.upsert(alertRow(this.source, { code, key, msg, detail })));
    this.sink.raiseKey(code, key, msg, detail);
  }

  async clear(key: string): Promise<void> {
    await this.stored(key, (s) => s.resolve(key));
  }

  /** Resolves this source's open alerts whose key starts with `prefix` and is not in `active`. */
  async settle(prefix: string, active: ReadonlySet<string>): Promise<void> {
    const open = (await this.stored(prefix, (s) => s.open(this.source))) ?? [];
    for (const k of open) if (k.startsWith(prefix) && !active.has(k)) await this.clear(k);
  }

  /** The store's answer; undefined without a store, or when the call failed. */
  private async stored<T>(
    alert: string,
    call: (s: AlertStore) => Promise<T>,
  ): Promise<T | undefined> {
    if (!this.store) return undefined;
    try {
      return await call(this.store);
    } catch (e) {
      this.log("warn", "alert store failed", { alert, error: errorName(e) });
      return undefined;
    }
  }
}
