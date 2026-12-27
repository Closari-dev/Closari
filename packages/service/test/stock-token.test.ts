// What stands behind an address of our contracts. The chain cannot prove that a token is the issuer's, so core's list decides.
import { describe, expect, test } from "bun:test";
import { chain } from "@closari/core";
import {
  type Address,
  ContractFunctionZeroDataError,
  HttpRequestError,
  toEventSelector,
} from "viem";
import {
  byView,
  changeBps,
  LIVE_CHAIN_ID,
  launchViews,
  leftOutOf,
  MULTIPLIER_EVENT,
  ORACLE_REGISTRY,
  resolveStocks,
  StockMismatchError,
  stockTokenOf,
} from "../src/index.ts";

const view = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
/** The allow-list, whose beacon is the hub. */
const LIST = view(0xa11);
const [NVDA, TSLA] = chain.LAUNCH_STOCKS.map((s) => s.token) as [Address, Address];
/** A client over view → stock token; an address that is not in it is no view. */
const over = (
  views: Record<string, string | Error>,
  registry: string = ORACLE_REGISTRY,
  /** What the hub says of a stock token, when that is another view. */
  hub: Record<string, string> = {},
) =>
  ({
    readContract: async ({
      address,
      functionName,
      args,
    }: {
      address: Address;
      functionName: string;
      args?: readonly string[];
    }) => {
      if (functionName === "BEACON") return view(0xbeac);
      if (functionName === "viewOf")
        return (
          hub[args?.[0] ?? ""] ?? Object.keys(views).find((v) => views[v] === args?.[0]) ?? view(0)
        );
      const t = views[address.toLowerCase()];
      if (t instanceof Error) throw t;
      if (!t) throw new ContractFunctionZeroDataError({ functionName: "token" });
      return functionName === "registry" ? registry : t;
    },
  }) as unknown as Parameters<typeof stockTokenOf>[0];

/** Core's list as it is before the views are made, whatever stands there now. */
const BEFORE = chain.LAUNCH_STOCKS.map((s) => ({ ...s, view: null }));

describe("resolveStocks", () => {
  const good = over({ [view(1)]: NVDA, [view(2)]: TSLA });
  test("on the live chain each address is a view of a stock that core knows, under its ticker", async () => {
    const named = [{ address: view(1), ticker: "NVDA" }, { address: view(2) }];
    const found = await resolveStocks(good, LIVE_CHAIN_ID, LIST, named, BEFORE);
    expect([...found]).toEqual([
      [view(1), NVDA],
      [view(2), TSLA],
    ]);
  });

  test("core's own list is the one that counts: its views pass, and any other one of the same stock is refused", async () => {
    const own = launchViews();
    for (const { address, ticker } of own) {
      const token = chain.LAUNCH_STOCKS.find((s) => s.ticker === ticker)?.token as Address;
      const right = over({ [address.toLowerCase()]: token }, ORACLE_REGISTRY, { [token]: address });
      const found = await resolveStocks(right, LIVE_CHAIN_ID, LIST, [{ address, ticker }]);
      expect([...found]).toEqual([[address, token]]);
      // The hub itself names it, and still it is not the one that core has.
      const other = resolveStocks(over({ [view(1)]: token }), LIVE_CHAIN_ID, LIST, [
        { address: view(1), ticker },
      ]);
      await expect(other).rejects.toThrow(`whose view is ${address}`);
    }
    // Before the launch there is none, and after it one for each stock.
    expect([0, chain.LAUNCH_STOCKS.length]).toContain(own.length);
  });

  test("another ticker, a strange token, the token itself and two views of one stock are refused", async () => {
    const refused = async (views: Record<string, string>, ...named: [number, string?][]) =>
      (
        await resolveStocks(
          over(views),
          LIVE_CHAIN_ID,
          LIST,
          named.map(([n, ticker]) => ({ address: view(n), ticker })),
        ).then(
          () => expect.unreachable(),
          (e) => {
            expect(e).toBeInstanceOf(StockMismatchError);
            return e as Error;
          },
        )
      ).message;
    expect(await refused({ [view(1)]: NVDA }, [1, "TSLA"])).toContain("stands for NVDA");
    expect(await refused({ [view(1)]: view(99) }, [1])).toContain("not in LAUNCH_STOCKS");
    expect(await refused({}, [1])).toContain("is no view of a stock token");
    expect(await refused({ [view(1)]: NVDA, [view(2)]: NVDA }, [1], [2])).toContain(
      `${view(2)} is not the hub's view of NVDA`,
    );
    // Every problem is named at once.
    expect(await refused({ [view(1)]: view(99) }, [1], [2])).toMatch(/not in .*; .* is no view/);
  });

  test("another registry, and another view than core names, are refused too", async () => {
    const one = [{ address: view(1) }];
    const strange = over({ [view(1)]: NVDA }, view(0xbad));
    await expect(resolveStocks(strange, LIVE_CHAIN_ID, LIST, one)).rejects.toThrow(
      "reads the pause from",
    );
    const known = chain.LAUNCH_STOCKS.map((s) => ({
      ...s,
      view: s.ticker === "NVDA" ? view(5) : null,
    }));
    expect(launchViews(known)).toEqual([{ address: view(5), ticker: "NVDA" }]);
    await expect(resolveStocks(good, LIVE_CHAIN_ID, LIST, one, known)).rejects.toThrow(
      "whose view is",
    );
    const right = over({ [view(5)]: NVDA });
    expect((await resolveStocks(right, LIVE_CHAIN_ID, LIST, launchViews(known), known)).size).toBe(
      1,
    );
  });

  test("a look-alike that says the right things of itself is not the hub's view", async () => {
    const forged = over({ [view(1)]: NVDA }, ORACLE_REGISTRY, { [NVDA]: view(9) });
    await expect(
      resolveStocks(forged, LIVE_CHAIN_ID, LIST, [{ address: view(1), ticker: "NVDA" }]),
    ).rejects.toThrow("somebody else made it");
  });

  test("a read that fails says nothing about the address", async () => {
    const down = new HttpRequestError({ url: "https://rpc.example/key", status: 503 });
    await expect(
      resolveStocks(over({ [view(1)]: down }), LIVE_CHAIN_ID, LIST, [{ address: view(1) }]),
    ).rejects.toBeInstanceOf(HttpRequestError);
    await expect(stockTokenOf(over({ [view(1)]: down }), view(1))).rejects.toThrow();
  });

  test("on a local chain an address without a view behind it is the token", async () => {
    expect([...(await resolveStocks(over({}), 31337, LIST, [{ address: view(7) }]))]).toEqual([
      [view(7), view(7)],
    ]);
  });
});

test("the event of a changed multiplier has the topic that NVDAc sent at block 74313269", () => {
  expect(toEventSelector(MULTIPLIER_EVENT)).toBe(
    "0x2205df4534432b2f60654a3fdb48737ffdaf3e9edb1a498bd985bc026b15b055",
  );
  // That change, and the split of a stock, in basis points rounded up.
  expect(changeBps(1_000_537_939_576_369_481n, 1_001_250_567_336_180_055n)).toBe(8);
  expect([changeBps(10n ** 18n, 8n * 10n ** 18n), changeBps(8n, 1n), changeBps(5n, 5n)]).toEqual([
    70_000, 8_750, 0,
  ]);
});

test("core's lists by the addresses that the chain uses; another chain than Base leaves no day out", () => {
  const list = [
    { token: NVDA, day: "a" },
    { token: TSLA, day: "b" },
  ];
  const views = new Map([[view(1), NVDA.toLowerCase() as Address]]);
  expect(byView(list, views)).toEqual([
    { token: view(1), day: "a" },
    { token: TSLA, day: "b" },
  ]);
  expect(leftOutOf(LIVE_CHAIN_ID).days?.length).toBeGreaterThan(0);
  expect(leftOutOf(31337)).toEqual({ days: [], open: [] });
});
