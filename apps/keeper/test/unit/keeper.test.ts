import { afterAll, describe, expect, test } from "bun:test";
import { settlement } from "@closari/core";
import { createAlerts, jsonLogger } from "@closari/service";
import { getAddress } from "viem";
import { loadConfig } from "../../src/config.ts";
import { createKeeper } from "../../src/keeper.ts";
import { D, T1 } from "./fixtures.ts";
import { FACTORY, StubChain } from "./stub-chain.ts";

const END = settlement.SETTLE_WINDOW;
const chains: StubChain[] = [];
afterAll(() => {
  for (const c of chains) c.stop();
});

/** The real keeper on a stub chain, and every line it logs. */
async function start(env: Record<string, string> = {}) {
  const chain = new StubChain();
  chains.push(chain);
  const lines: string[] = [];
  const log = jsonLogger((l) => lines.push(l), "debug");
  const alerts = createAlerts({ log, clock: () => 0 });
  const keeper = await createKeeper(
    loadConfig({
      RPC_URL: chain.url,
      KEEPER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      FACTORY_ADDRESS: FACTORY,
      ...env,
    }),
    { log, alerts },
  );
  /** Ticks every 30 s from `from` up to `to` (seconds after the bell); the next run goes on where this one ended. */
  const run = async (from: number, to: number) => {
    for (chain.now = from; chain.now <= to; chain.now += 30) await keeper.tick();
  };
  return { chain, keeper, alerts, lines, run };
}

describe("the keeper's loop", () => {
  // The waits reach their cap within minutes, so starting late in the window shows the same schedule. The start times
  // are chosen so that a keeper that only caps its waits, without looking at the end of the window, tries at
  // bell + 7,090 s and has no try left after that.
  test.each([
    ["Internal error", -32603, 6_040, []],
    ["insufficient funds for gas", -32000, 6_070, ["action:settleClose:InsufficientFunds"]],
  ])(
    "reads work but sending fails (%s) until a minute before the window closes: the day still settles",
    async (message, code, from, alerted) => {
      const k = await start();
      k.chain.fail.eth_sendRawTransaction = { code, message };
      await k.run(from, END - 61);
      expect(k.chain.sent).toEqual([]);
      expect(k.chain.refused.at(-1)).toEqual({ at: 7_090, call: "settleClose" });
      k.chain.fail.eth_sendRawTransaction = undefined;
      await k.run(k.chain.now, END);
      expect(k.chain.sent[0]).toEqual({ at: 7_150, call: "settleClose" });
      // A node failure is no alert of its own (noDayFinal says that the day is late); an empty wallet is.
      const keys = k.alerts.sent.map((a) => a.key);
      expect(keys.filter((x) => x.startsWith("action:"))).toEqual(alerted);
      expect(keys.some((x) => x.startsWith("noDayFinal:"))).toBe(true);
    },
    30_000,
  );
});

describe("a token taken off the allow-list while its day is live", () => {
  /** The keeper's transactions and alerts from `from` to `to`, after an AssetSet with `listed`. The next session
   *  after the fixture's day is an early close, so the listed token lists it only with LIST_EARLY_CLOSE. */
  async function dayOf(o: { listed: boolean; restart?: boolean }, from: number, to: number) {
    const k = await start({ LIST_EARLY_CLOSE: "true" });
    if (!o.restart) await k.run(-3_600, -3_600);
    k.chain.now = -3_570;
    k.chain.setListed(o.listed);
    await k.run(from, to);
    return { calls: k.chain.sent.map((x) => x.call), alerts: k.alerts.sent.map((a) => a.key) };
  }

  test("its day is still settled and swept; only a token on the list gets a new day", async () => {
    const finished = ["settleClose", "settleMarkets", "sweep"];
    expect((await dayOf({ listed: true }, 600, 900)).calls).toEqual([...finished, "listDay"]);
    expect((await dayOf({ listed: false }, 600, 900)).calls).toEqual(finished);
  }, 30_000);

  test("a keeper started after that finds the day too", async () => {
    const { calls } = await dayOf({ listed: false, restart: true }, 600, 900);
    expect(calls).toEqual(["settleClose", "settleMarkets", "sweep"]);
  }, 30_000);

  test("its day is still watched, and expires when the settle window has closed", async () => {
    const { calls, alerts } = await dayOf({ listed: false }, END + 10, END + 300);
    expect(calls).toEqual(["voidExpired", "settleMarkets", "sweep"]);
    const day = `${getAddress(T1)}:${D}`;
    expect(alerts).toEqual([`noDayFinal:${day}`, `dayVoid:${day}`]);
  }, 30_000);
});
