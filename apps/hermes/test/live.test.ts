import { expect, test } from "bun:test";
import { HermesClient, type Hex } from "../src/index.ts";

// Live check against a real Hermes endpoint. Skipped unless HERMES_URL is set (Backend §4.2; the key terms are U).
// HERMES_LIVE_FEED (a feed id) and HERMES_LIVE_TS (a past second) pick what to fetch.
const url = process.env.HERMES_URL;
const feed = process.env.HERMES_LIVE_FEED as Hex | undefined;
const ts = Number(process.env.HERMES_LIVE_TS ?? 0);

test.skipIf(!url || !feed || !ts)(
  "live Hermes returns the first update at or after a second",
  async () => {
    const c = new HermesClient({
      url: url as string,
      apiKey: process.env.HERMES_API_KEY,
      apiKeyHeader: process.env.HERMES_API_KEY_HEADER,
    });
    const u = await c.fetchUpdateAt(feed as Hex, ts);
    expect(u).not.toBeNull();
    expect(u?.publishTime).toBeGreaterThanOrEqual(ts);
    expect(u?.updateData.length).toBeGreaterThan(0);
  },
);
