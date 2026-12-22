// The test network's parts: what a visitor reads in every state, and that a site for chain 4663 shows none of it.
import { afterAll, describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type Live, LiveContext } from "../../src/app/context.ts";
import { TestBanner, TestMoney } from "../../src/app/TestNetwork.tsx";
import { askFaucet, faucetText } from "../../src/live/faucet.ts";

const ACCOUNT = "0x00000000000000000000000000000000000000A1" as const;
const URL_ = "http://127.0.0.1:1/faucet";
const H = (n: number) => `0x${String(n).repeat(64)}`;

const KEY = "VITE_CLOSARI_CHAIN_ID";
const before = process.env[KEY];
afterAll(() => {
  if (before === undefined) delete process.env[KEY];
  else process.env[KEY] = before;
});
/** Renders as a build for `built` with `chainId` in its configuration. */
const html = (el: ReactElement, chainId: number, over: Partial<Live> = {}, built = chainId) => {
  process.env[KEY] = String(built);
  const live = {
    cfg: { chainId, faucetUrl: URL_ },
    wallet: { status: "connected", account: ACCOUNT, error: null },
    ...over,
  } as unknown as Live;
  return renderToStaticMarkup(<LiveContext.Provider value={live}>{el}</LiveContext.Provider>)
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&#x27;", "'")
    .replace(/\s+/g, " ");
};

describe("the test network's parts", () => {
  test("on the test network: the strip, the network button and the faucet button", () => {
    expect(html(<TestBanner />, 31337)).toContain(
      "Test network. Real prices, test money, no real value.",
    );
    const panel = html(<TestMoney />, 31337);
    expect(panel).toContain("Add the test network to your wallet");
    expect(panel).toContain("Get test money");
  });

  test("on chain 4663 there is nothing, whichever of the two chain ids says so", () => {
    for (const el of [<TestBanner key="b" />, <TestMoney key="m" />]) {
      expect(html(el, 4663)).toBe("");
      expect(html(el, 4663, {}, 31337)).toBe("");
      expect(html(el, 31337, {}, 4663)).toBe("");
    }
  });

  test("without a wallet: connect; without a faucet: no faucet button", () => {
    const out = html(<TestMoney />, 31337, {
      wallet: { status: "disconnected", account: null, error: null },
    } as unknown as Partial<Live>);
    expect(out).toContain("Connect a wallet");
    expect(out).not.toContain("Get test money");
    const plain = html(<TestMoney />, 31337, {
      cfg: { chainId: 31337, faucetUrl: null },
    } as unknown as Partial<Live>);
    expect(plain).toContain("Add the test network to your wallet");
    expect(plain).not.toContain("Get test money");
  });
});

describe("askFaucet", () => {
  const mined = { waitForTransactionReceipt: async () => ({ status: "success" }) } as never;
  const answers = (status: number, body: unknown) =>
    (async () => Response.json(body, { status })) as unknown as typeof fetch;
  const ask = (f: typeof fetch, reader = mined) =>
    askFaucet({ url: URL_, account: ACCOUNT, reader }, f);

  test("sends the account as JSON, and is done when both payments are in a block", async () => {
    const calls: [string, RequestInit][] = [];
    const f = (async (u: string, i: RequestInit) => {
      calls.push([u, i]);
      return Response.json({ ethTx: H(1), usdgTx: H(2) });
    }) as unknown as typeof fetch;
    expect(await ask(f)).toEqual({ kind: "sent", arrived: true });
    expect(calls[0]?.[0]).toBe(URL_);
    expect(calls[0]?.[1].body).toBe(JSON.stringify({ address: ACCOUNT }));
    expect(calls[0]?.[1].headers).toEqual({ "content-type": "application/json" });
  });

  test("sent, but not seen in a block yet or reverted, never claims the money is there", async () => {
    const ok = answers(200, { ethTx: H(1), usdgTx: H(2) });
    const never = {
      waitForTransactionReceipt: () => Promise.reject(new Error("timeout")),
    } as never;
    const reverted = {
      waitForTransactionReceipt: async () => ({ status: "reverted" }),
    } as never;
    for (const reader of [never, reverted])
      expect(await ask(ok, reader)).toEqual({ kind: "sent", arrived: false });
  });

  test.each([
    [429, "ALREADY", "already"],
    [503, "DAY_FULL", "full"],
    [403, "REFUSED", "refused"],
    [400, "BAD_ADDRESS", "refused"],
    [429, "TOO_MANY", "busy"],
    [503, "BUSY", "busy"],
    [503, "OFF", "offline"],
    [502, "FAILED", "offline"],
    [403, "ORIGIN", "offline"],
    [500, "constructor", "offline"],
  ])("status %p with %p is %p", async (status, code, kind) => {
    const s = await ask(answers(status, { error: { code, message: "x" } }));
    expect(s.kind).toBe(kind as typeof s.kind);
  });

  test("no answer, a page instead of JSON, and an answer without hashes are offline", async () => {
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const page = (async () => new Response("<html>", { status: 502 })) as unknown as typeof fetch;
    for (const f of [
      down,
      page,
      answers(200, {}),
      answers(200, null),
      answers(200, { ethTx: "x" }),
    ])
      expect(await ask(f)).toEqual({ kind: "offline" });
  });

  test("every state has a sentence of its own", () => {
    const texts = [
      faucetText({ kind: "waiting" }),
      faucetText({ kind: "sent", arrived: true }),
      faucetText({ kind: "sent", arrived: false }),
      ...(["already", "full", "refused", "busy", "offline"] as const).map((kind) =>
        faucetText({ kind }),
      ),
    ];
    expect(texts.every((t) => t && t.length > 10)).toBe(true);
    expect(new Set(texts).size).toBe(texts.length);
    expect(faucetText({ kind: "idle" })).toBeNull();
  });
});
