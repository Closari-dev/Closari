import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { calendar, chain, steps } from "../src/index.ts";

const ROOT = join(import.meta.dir, "../../..");
const E18 = 10n ** 18n;
const ex = steps.EX_DAYS[0] as steps.ExDay; // NVDA, 2026-12-02
const dayOf = (iso: string): steps.StepDay => {
  const s = calendar.sessionFor(iso);
  if (!s) throw new Error(`${iso} is no session`);
  return { token: ex.token, dayId: s.dayId, openTs: s.openTs, closeTs: s.closeTs };
};
const E = dayOf(ex.day);
const at = (iso: string, h: number, m: number) => calendar.etToUtcSeconds(iso, h, m);
const state = (effectiveAt: number, next = E18): steps.StepState => ({
  uiMultiplier: E18,
  newUIMultiplier: next,
  effectiveAt: BigInt(effectiveAt),
});

/** What the token said on chain 4663, at the listing and at the settlement of its ex-day. */
type Read = { uiMultiplier: string; newUIMultiplier: string; effectiveAt: string };
const recorded = readFileSync(join(ROOT, "replay/datasets/sample/tokens/NVDA.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l) as { iso: string; listing: Read; settlement: Read })
  .find((r) => r.iso === ex.day) as { listing: Read; settlement: Read };
const read = (r: Read): steps.StepState => ({
  uiMultiplier: BigInt(r.uiMultiplier),
  newUIMultiplier: BigInt(r.newUIMultiplier),
  effectiveAt: BigInt(r.effectiveAt),
});

describe("the list of known ex-days", () => {
  test("each is a session of a token in the asset file, once, with its source", () => {
    const { assets } = JSON.parse(
      readFileSync(join(ROOT, "contracts/config/assets.4663.json"), "utf8"),
    ) as { assets: Record<string, { token: string }> };
    for (const e of steps.exDaysOf(4663)) {
      expect(calendar.sessionFor(e.day)).not.toBeNull();
      expect(e.token.toLowerCase()).toBe(assets[e.ticker]?.token.toLowerCase() as string);
      expect(e.source).toStartWith("https://");
    }
    const keys = steps.EX_DAYS.map((e) => `${e.token.toLowerCase()}:${e.day}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("how far the list was checked", () => {
  const text = (path: string) => readFileSync(join(ROOT, path), "utf8");
  test("every stock of the launch has a date and a source, under its own token", () => {
    const { assets } = JSON.parse(text("infra/launch/manifest.example.json")) as {
      assets: Record<string, { token: string }>;
    };
    for (const [ticker, { token }] of Object.entries(assets)) {
      const check = steps.stepCheckOf(token.toUpperCase().replace("0X", "0x"));
      expect([ticker, check?.ticker]).toEqual([ticker, ticker]);
    }
    const env = text("infra/shared-host/production/production.env.example");
    // The keeper lists by the views, which exist only after the deploy: the template must not name a token, and
    // prepare-mainnet.sh writes the line from the deploy record.
    expect(/^TOKENS=(.*)$/m.exec(env)?.[1]?.trim()).toBe("");
    expect(text("infra/shared-host/production/prepare-mainnet.sh")).toMatch(
      /set_env keeper TOKENS /,
    );
  });
  test("every stock of the launch on Base has a check; none stands for a stock that is not launched", () => {
    const base = steps.stepChecksOf(chain.BASE.id);
    for (const s of chain.LAUNCH_STOCKS)
      expect([s.ticker, base.some((c) => c.token === s.token)]).toEqual([s.ticker, true]);
    expect(base).toHaveLength(chain.LAUNCH_STOCKS.length);
    // Palantir's token on Base: its feed is too young, so it is not launched, and nothing here may find it.
    const pltr = "0xb2000000000000000000007d16372840dF4dAbbe";
    if (!chain.LAUNCH_STOCKS.some((s) => s.ticker === "PLTR")) {
      expect(chain.stockOf(pltr)).toBeUndefined();
      expect(steps.stepCheckOf(pltr)).toBeUndefined();
    }
  });
  test("each entry is well formed, once per token, and every ex-day belongs to a checked stock", () => {
    for (const c of steps.STEP_CHECKS) {
      expect(calendar.isoOf(calendar.dayIdOf(c.checkedUntil))).toBe(c.checkedUntil);
      expect(c.source).toStartWith("https://");
    }
    const tokens = steps.STEP_CHECKS.map((c) => c.token.toLowerCase());
    expect(new Set(tokens).size).toBe(tokens.length);
    for (const e of steps.EX_DAYS) expect(tokens).toContain(e.token.toLowerCase());
  });
  test("each chain has its own tokens; a test network and a local node get all", () => {
    const base = steps.stepChecksOf(chain.BASE.id);
    expect(base.map((c) => [c.ticker, c.token])).toEqual(
      chain.LAUNCH_STOCKS.map((s) => [s.ticker, s.token]),
    );
    // The company's dates hold for any token; they do not cover payment days, and each entry says so.
    for (const c of base) expect(c.open).toContain("on its payment day, not on the ex-day");
    expect(steps.exDaysOf(chain.BASE.id)).toEqual([]);
    expect(steps.exDaysOf(4663)).toEqual([ex]);
    for (const c of steps.stepChecksOf(4663))
      expect(base.map((b) => b.token)).not.toContain(c.token);
    for (const id of [46630, 31337]) {
      expect(steps.stepChecksOf(id)).toBe(steps.STEP_CHECKS);
      expect(steps.exDaysOf(id)).toBe(steps.EX_DAYS);
    }
  });
  test("the days left: 0 on the last day, then below", () => {
    const c = { ...(steps.STEP_CHECKS[0] as steps.StepCheck), checkedUntil: "2027-02-26" };
    const end = calendar.dayIdOf("2027-02-27") * 86_400;
    expect(steps.checkedDaysLeft(c, end - 1)).toBe(0);
    expect(steps.checkedDaysLeft(c, end)).toBe(-1);
    expect(steps.checkedDaysLeft(c, end - 15 * 86_400)).toBe(14);
  });
});

describe("stepAhead", () => {
  test("NVDA's recorded step: unseen on the token at its listing, held by the list, free after it", () => {
    const [before, after] = [read(recorded.listing), read(recorded.settlement)];
    expect(steps.stepAhead(E, before, [])).toBeNull();
    expect(steps.stepAhead(E, before)).toEqual({ by: "list", exDay: ex });
    expect(steps.stepAhead(E, after)).toBeNull();
  });

  test("the day before an ex-day is free, a late step keeps the next session back, and not for ever", () => {
    const old = state(at("2026-11-10", 20, 0));
    expect(steps.stepAhead(dayOf("2026-12-01"), old)).toBeNull();
    expect(steps.stepAhead(dayOf("2026-12-03"), old)).toEqual({ by: "list", exDay: ex });
    expect(steps.stepAhead(dayOf("2026-12-07"), old)).toBeNull();
    expect(steps.stepAhead({ ...E, token: `0x${"12".repeat(20)}` }, old)).toBeNull();
  });

  test("a step counts as applied only after the bell before the ex-day", () => {
    const bell = at("2026-12-01", 16, 0);
    expect(steps.bellBefore(E.dayId)).toBe(bell);
    expect(steps.stepAhead(E, state(bell))).not.toBeNull();
    expect(steps.stepAhead(E, state(bell + 1))).toBeNull();
  });

  test("a token that could not be read holds a known day, and no other", () => {
    expect(steps.stepAhead(E, null)).toEqual({ by: "list", exDay: ex });
    expect(steps.stepAhead(dayOf("2026-12-09"), null)).toBeNull();
  });

  test("a pending change counts until an hour after the bell, as in the factory", () => {
    const d = dayOf("2026-12-09");
    const end = d.closeTs + 3_600;
    expect(steps.stepAhead(d, state(end, 2n * E18))).toEqual({ by: "token", effectiveAt: end });
    expect(steps.stepAhead(d, state(end + 1, 2n * E18))).toBeNull();
    // On an ex-day, a pending step that takes effect later is still to come.
    expect(steps.stepAhead(E, state(E.closeTs + 7_200, 2n * E18))).toEqual({
      by: "list",
      exDay: ex,
    });
  });
});

describe("heldForStep", () => {
  test("a step that came after listing had ended explains the day; an earlier one does not", () => {
    const d = dayOf("2026-12-09");
    expect(steps.heldForStep(d, state(d.openTs))).toBe(true); // a split at 9:30 ET
    expect(steps.heldForStep(d, state(d.openTs - 3_600))).toBe(false);
    expect(steps.heldForStep(d, state(d.closeTs + 3_601))).toBe(false);
    expect(steps.heldForStep(d, null)).toBe(false);
    expect(steps.heldForStep(E, null)).toBe(true);
  });
});
