// The market's own settings from the chain, against what the API put on the screen.
import { describe, expect, test } from "bun:test";
import { calendar } from "@closari/core";
import type { Address, PublicClient } from "viem";
import assets from "../../../../contracts/config/assets.4663.json" with { type: "json" };
import {
  compareShown,
  createSettingsReader,
  type MarketSettings,
  type Shown,
} from "../../src/live/chain/settings.ts";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const MARKET = A(1);
const shown: Shown = {
  ticker: "NVDA",
  date: "2026-11-25",
  kind: "RANGE",
  edges8: [18_800_000_000n, 19_400_000_000n],
  outcomes: 3,
  haltTs: 1_795_617_000,
  openingWad: [310n, 380n, 310n].map((x) => x * 10n ** 15n),
};
const onChain = (token: string) => ({
  token,
  dayId: calendar.dayIdOf("2026-11-25"),
  kind: 1,
  n: 3,
  edges: shown.edges8,
  haltTs: 1_795_617_000n,
  priorWad: shown.openingWad,
});
function client(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const reader = {
    readContract: async (q: { address: Address; functionName: string }) => {
      asked.push(q.functionName);
      const a = answers[q.functionName];
      if (a instanceof Error) throw a;
      return a;
    },
  } as unknown as PublicClient;
  return { reader, asked, answers };
}

describe("a market's settings on the chain", () => {
  test("4663: the ticker comes from the build's own list, for every stock on it", async () => {
    for (const [ticker, a] of Object.entries(assets.assets)) {
      const c = client({ config: onChain(a.token) });
      const read = createSettingsReader(c.reader, { chainId: 4663, factory: A(9) });
      const s = await read(MARKET);
      expect(s).toEqual({ ...shown, ticker });
      expect(compareShown({ ...shown, ticker }, s)).toBe("ok");
      // Nothing on the chain is asked for a name.
      expect(c.asked).toEqual(["config"]);
    }
  });

  test("4663: a token that the build does not know cannot be confirmed", async () => {
    const { reader } = client({ config: onChain(A(77)) });
    const s = await createSettingsReader(reader, { chainId: 4663, factory: A(9) })(MARKET);
    expect(s.ticker).toBeNull();
    expect(compareShown(shown, s)).toBe("unread");
    expect(compareShown({ ...shown, date: "2026-11-27" }, s)).toBe("differs");
  });

  test("31337: the day's mock feed names the stock", async () => {
    const { reader } = client({
      config: onChain(A(77)),
      dayInfo: { clFeed: A(8) },
      description: "RHNVDA / USD",
    });
    const s = await createSettingsReader(reader, { chainId: 31337, factory: A(9) })(MARKET);
    expect(compareShown(shown, s)).toBe("ok");
  });

  test("read once; a failed read is asked again", async () => {
    const c = client({ config: new Error("no answer") });
    const read = createSettingsReader(c.reader, { chainId: 4663, factory: A(9) });
    await expect(read(MARKET)).rejects.toThrow("no answer");
    c.answers.config = onChain(assets.assets.NVDA.token);
    expect((await read(MARKET)).ticker).toBe("NVDA");
    await read(MARKET.toUpperCase().replace("0X", "0x") as Address);
    expect(c.asked).toEqual(["config", "config"]);
  });

  test("each setting on its own makes a difference", () => {
    const s: MarketSettings = { ...shown };
    expect(compareShown(shown, s)).toBe("ok");
    const others: Partial<MarketSettings>[] = [
      { ticker: "TSLA" },
      { date: "2026-11-24" },
      { kind: "ABOVE" },
      { outcomes: 4 },
      { haltTs: shown.haltTs + 1 },
      { openingWad: [380n, 310n, 310n].map((x) => x * 10n ** 15n) },
      { edges8: [18_800_000_000n, 19_400_000_001n] },
      { edges8: [18_800_000_000n] },
      { edges8: [19_400_000_000n, 18_800_000_000n] },
    ];
    for (const o of others)
      expect([o, compareShown(shown, { ...s, ...o })]).toEqual([o, "differs"]);
  });
});
