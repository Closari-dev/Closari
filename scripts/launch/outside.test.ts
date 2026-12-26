// What the contracts build on, with a made-up chain: every answer that is wrong has to be found. launch:outside asks the real one.
import { describe, expect, test } from "bun:test";
import { chain } from "@closari/core";
import { type Address, type Hex, pad } from "viem";
import pins from "../../contracts/config/chain.8453.json";
import { REAL_CODE, SAFE_CODE } from "../test/e2e/chain.ts";
import { type CompleteManifest, PINNED } from "./input.ts";
import {
  coinbaseList,
  listProblem,
  outsideFindings,
  outsideLines,
  outsideProblem,
  safeProblem,
  silentFeed,
} from "./outside.ts";
import { synthetic, syntheticManifest } from "./testing.ts";

const m = syntheticManifest() as CompleteManifest;
const at = (byte: number) => synthetic(byte) as Address;
const [NVDA] = chain.LAUNCH_STOCKS;
const NVDA_FEED = NVDA?.feed as Address;
const NVDA_TOKEN = NVDA?.token as Address;
const NOW = 1_798_000_000n;
const ONE = 10n ** 18n;

type World = {
  code: Record<string, Hex>;
  /** By address and function; a function gets the arguments. */
  says: Record<string, unknown>;
  slots: Record<string, Hex>;
};
const key = (address: string, name: string) => `${address.toLowerCase()} ${name}`;
const IMPLEMENTATION = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
function good(): World {
  const w: World = { code: {}, says: {}, slots: {} };
  const say = (address: string, answers: Record<string, unknown>) => {
    for (const [name, value] of Object.entries(answers)) w.says[key(address, name)] = value;
  };
  const { usdg, permit2, oracleRegistry, b20Factory } = PINNED;
  w.code[usdg.address.toLowerCase()] = REAL_CODE.usdg;
  w.code[permit2.address.toLowerCase()] = REAL_CODE.permit2;
  w.code[oracleRegistry.address.toLowerCase()] = REAL_CODE.oracleRegistry;
  w.slots[key(usdg.address, IMPLEMENTATION)] = pad(pins.usdg.implementation as Hex);
  say(usdg.address, { symbol: "USDC", decimals: 6, paused: false });
  say(usdg.address, { DOMAIN_SEPARATOR: chain.COIN.domainSeparator });
  const tokens = chain.LAUNCH_STOCKS.map(({ token }) => token.toLowerCase());
  say(b20Factory, { isB20Initialized: ([t]: [string]) => tokens.includes(t.toLowerCase()) });
  say(oracleRegistry.address, { getOracleParams: () => [ONE, false] });
  for (const { ticker, symbol, token, feed } of chain.LAUNCH_STOCKS) {
    w.code[token.toLowerCase()] = "0xef";
    say(token, { symbol, decimals: 8, uiMultiplier: ONE, newUIMultiplier: ONE, effectiveAt: 0n });
    say(feed, { description: `Coinbase ${ticker}`, decimals: 8, phaseId: 2, aggregator: at(0x77) });
    say(feed, { phaseAggregators: at(0x77), latestRoundData: [1n, 5n, 0n, NOW - 3_600n, 1n] });
  }
  return w;
}
const clientOf = (w: World) =>
  ({
    getCode: async ({ address }: { address: string }) => w.code[address.toLowerCase()],
    getStorageAt: async ({ address, slot }: { address: string; slot: string }) =>
      w.slots[key(address, slot)] ?? pad("0x0"),
    getBlock: async () => ({ timestamp: NOW }),
    readContract: async (call: { address: string; functionName: string; args?: unknown }) => {
      const answer = w.says[key(call.address, call.functionName)];
      if (answer === undefined) throw new Error("reverted");
      return typeof answer === "function" ? answer(call.args) : answer;
    },
  }) as never;

const LISTED = chain.LAUNCH_STOCKS.map(({ token, symbol }) => ({
  ...{ contract_address: token.toLowerCase(), symbol },
}));
const listOf = (...pages: unknown[][]) => {
  const asked: string[] = [];
  const get = async (url: string) => {
    asked.push(url);
    const next = asked.length < pages.length ? `page ${asked.length}` : null;
    return Response.json({ tokens: pages[asked.length - 1], next_page_token: next });
  };
  return { get, asked };
};
/** What is wrong when one thing is changed, without the multisigs, which have a test of their own. */
async function says(change: (w: World) => void = () => {}, list: unknown[] = LISTED) {
  const w = good();
  change(w);
  const { get } = listOf(list);
  const found = await outsideFindings(clientOf(w), { ...m, multisigs: {} } as never, { get });
  return { problem: outsideProblem(found), lines: outsideLines(found) };
}
const set = (address: string, name: string, value: unknown) => (w: World) => {
  w.says[key(address, name)] = value;
};

describe("what the contracts build on", () => {
  test("is in order when every answer is the reviewed one", async () => {
    const { problem, lines } = await says();
    expect(problem).toBeNull();
    expect(lines).toHaveLength(4 + 2 * chain.LAUNCH_STOCKS.length + 1);
    for (const line of lines) expect(line).toStartWith("ok     ");
  });

  const { usdg, permit2, oracleRegistry, b20Factory } = PINNED;
  const rows: [string, (w: World) => void, string][] = [
    [
      "a coin with other code",
      (w) => (w.code[usdg.address.toLowerCase()] = "0x60"),
      "USDC: it has other code",
    ],
    ["a paused coin", set(usdg.address, "paused", true), "Circle has paused it"],
    [
      "another signature domain",
      set(usdg.address, "DOMAIN_SEPARATOR", pad("0x1")),
      "another domain",
    ],
    [
      "another Permit2",
      (w) => delete w.code[permit2.address.toLowerCase()],
      "Permit2: it has other code",
    ],
    [
      "another registry",
      (w) => (w.code[oracleRegistry.address.toLowerCase()] = "0x60"),
      "Coinbase's registry: it has other code",
    ],
    [
      "a factory that says yes to everything",
      set(b20Factory, "isB20Initialized", true),
      "which it is not",
    ],
    [
      "a factory that says no",
      set(b20Factory, "isB20Initialized", false),
      "NVDA's token: Base's factory does not know it",
    ],
    [
      "no factory at all",
      (w) => delete w.says[key(b20Factory, "isB20Initialized")],
      "could not be checked",
    ],
    [
      "a token with real code",
      (w) => (w.code[NVDA_TOKEN.toLowerCase()] = "0x60"),
      "not the single byte",
    ],
    ["another symbol", set(NVDA_TOKEN, "symbol", "NVDAx"), "NVDA's token: its symbol is NVDAx"],
    [
      "a paused price",
      set(oracleRegistry.address, "getOracleParams", [ONE, true]),
      "Coinbase has paused its price",
    ],
    [
      "a registry that knows another multiplier",
      set(oracleRegistry.address, "getOracleParams", [2n * ONE, false]),
      "Coinbase's registry says 2000000000000000000",
    ],
    [
      "a registry that does not answer",
      (w) => delete w.says[key(oracleRegistry.address, "getOracleParams")],
      "NVDA's token: could not be checked",
    ],
    [
      "another stock's feed",
      set(NVDA_FEED, "description", "Coinbase TSLA"),
      'it calls itself "Coinbase TSLA"',
    ],
    [
      "the feed that runs all day",
      set(NVDA_FEED, "description", "Coinbase NVDA (24/7)"),
      "it calls itself",
    ],
    [
      "an aggregator in place of the proxy",
      set(NVDA_FEED, "phaseAggregators", at(0x78)),
      "not Chainlink's proxy",
    ],
    [
      "an old price",
      set(NVDA_FEED, "latestRoundData", [1n, 5n, 0n, NOW - 91n * 3_600n, 1n]),
      "91 hours old",
    ],
    ["no price", set(NVDA_FEED, "latestRoundData", [1n, 0n, 0n, NOW, 1n]), "it has no price"],
    ["another scale", set(NVDA_FEED, "decimals", 18), "it has 18 decimals"],
  ];
  for (const [name, change, reason] of rows)
    test(`${name} is found`, async () => {
      expect((await says(change)).problem).toContain(reason);
    });

  test("an old price says when to try again, and one that should be new says so (review of 2026-12-26)", () => {
    const ts = (iso: string) => BigInt(Date.parse(iso) / 1_000);
    // AMZN over Christmas 2026: its last round came on Thursday morning, and the feeds rest until Sunday 20:00 ET.
    const [last, sunday] = [ts("2026-12-24T05:57:26Z"), ts("2026-12-28T00:59:00Z")];
    expect(silentFeed(sunday - last, sunday)).toBe(
      "its newest price is 91 hours old. The feeds rest until 2026-12-28T01:00 UTC: try again an hour after that. If it is still silent then, it may be dead",
    );
    const monday = ts("2026-12-28T03:00:00Z");
    expect(silentFeed(monday - last, monday)).toBe(
      "its newest price is 93 hours old, and the feeds are writing now: this one may be dead",
    );
  });

  test("a step that is scheduled and new code behind the coin are told, and are no fault", async () => {
    const { problem, lines } = await says((w) => {
      set(NVDA_TOKEN, "newUIMultiplier", 8n * ONE)(w);
      set(NVDA_TOKEN, "effectiveAt", NOW)(w);
      w.slots[key(usdg.address, IMPLEMENTATION)] = pad(at(0x42));
    });
    expect(problem).toBeNull();
    expect(lines[0]).toStartWith("NOTICE USDC: CHANGED");
    expect(lines.join("\n")).toContain("NOTICE NVDA's token: A STEP IS SCHEDULED");
  });
});

describe("Coinbase's public list", () => {
  const tokens = Object.fromEntries(
    chain.LAUNCH_STOCKS.map(({ ticker, token }) => [ticker, token]),
  );

  test("is read to its last page", async () => {
    const { get, asked } = listOf([LISTED[0]], [LISTED[1]], LISTED.slice(2));
    expect(await coinbaseList(get)).toEqual(LISTED);
    expect(asked[0]).toBe("https://api.coinbase.com/v1/tokenized-stocks");
    expect(asked[2]).toEndWith("?page_token=page%202");
  });

  test("names each token by address and symbol; anything else is a fault", async () => {
    expect(listProblem(tokens, LISTED)).toBeNull();
    expect(listProblem(tokens, LISTED.slice(1))).toBe("NVDA: the list has no NVDAc");
    const last = LISTED.at(-1);
    expect(listProblem(tokens, [...LISTED, last as (typeof LISTED)[number]])).toContain(
      `${last?.symbol} 2 times`,
    );
    const moved = [{ contract_address: at(0x66), symbol: "NVDAc" }, ...LISTED.slice(1)];
    expect(listProblem(tokens, moved)).toContain(`has NVDAc at ${at(0x66)}, not at`);
    expect((await says(() => {}, moved)).problem).toContain("Coinbase's list: NVDA");
  });

  test("a list in another form, one that never ends and one that is down are not taken for a good one", async () => {
    await expect(coinbaseList(async () => Response.json({ data: [] }))).rejects.toThrow(
      "another form",
    );
    await expect(coinbaseList(async () => new Response("", { status: 503 }))).rejects.toThrow(
      "503",
    );
    const endless = async () => Response.json({ tokens: [], next_page_token: "x" });
    await expect(coinbaseList(endless)).rejects.toThrow("more than 60 pages");
  });
});

describe("a multisig on Base", () => {
  const SAFE = at(0x21);
  const { owners, threshold } = m.multisigs.owner;
  const multisig = { address: SAFE, owners, threshold };
  const [, , , , , SINGLETON] = PINNED.safe.implementations.addresses as Address[];
  const [, , HANDLER] = PINNED.safe.fallbackHandlers.addresses as Address[];
  const HANDLER_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";
  const GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
  const MODULE_GUARD_SLOT = "0xb104e0b93118902c651344349b610029d694cfdec91c589c91ebafbcd0289947";
  const world = (): World => ({
    code: {
      [SAFE.toLowerCase()]: SAFE_CODE.proxy150 as Hex,
      [(SINGLETON as Address).toLowerCase()]: SAFE_CODE.safeL2_150 as Hex,
      [(HANDLER as Address).toLowerCase()]: SAFE_CODE.handler150 as Hex,
    },
    slots: {
      [key(SAFE, "0x0")]: pad(SINGLETON as Hex),
      [key(SAFE, HANDLER_SLOT)]: pad(HANDLER as Hex),
    },
    says: {
      [key(SAFE, "VERSION")]: "1.5.0",
      [key(SAFE, "nonce")]: 0n,
      [key(SAFE, "getOwners")]: [...owners].reverse(),
      [key(SAFE, "getThreshold")]: BigInt(threshold),
      [key(SAFE, "getModulesPaginated")]: [[], at(0x01)],
    },
  });
  const problem = (change: (w: World) => void, isUnused = true) => {
    const w = world();
    change(w);
    return safeProblem(clientOf(w), multisig, isUnused);
  };

  test("has the manifest's owners and threshold, and nothing that acts without them", async () => {
    // Everything is right up to the search for its creation, which this made-up chain does not have.
    await expect(problem(() => {})).rejects.toThrow();
    const rows: [(w: World) => void, string][] = [
      [(w) => delete w.code[SAFE.toLowerCase()], "there is no contract at this address on Base"],
      [(w) => (w.code[SAFE.toLowerCase()] = "0x60"), "its code is no Safe's"],
      [(w) => (w.slots[key(SAFE, "0x0")] = pad(at(0x66))), "which is not Safe's"],
      [(w) => (w.slots[key(SAFE, HANDLER_SLOT)] = pad(at(0x66))), "fallback handler"],
      [set(SAFE, "getOwners", [...owners.slice(1), at(0x66)]), "its owners are"],
      [set(SAFE, "getThreshold", 1n), "it asks for 1 signatures, not"],
      [set(SAFE, "getModulesPaginated", [[at(0x66)], at(0x01)]), "it has the module"],
      [(w) => (w.slots[key(SAFE, GUARD_SLOT)] = pad(at(0x66))), "it has the guard"],
      [(w) => (w.slots[key(SAFE, MODULE_GUARD_SLOT)] = pad(at(0x66))), "it has the module guard"],
      [set(SAFE, "nonce", 2n), "it has sent 2 transactions already"],
      [set(SAFE, "VERSION", "9.9.9"), "a version that is not known"],
    ];
    for (const [change, reason] of rows) expect(await problem(change)).toContain(reason);
    // After the setup a Safe has been used, and that is right.
    await expect(problem(set(SAFE, "nonce", 2n), false)).rejects.toThrow();
  });
});
