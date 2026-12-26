// The mainnet is Base and its coin is USDC: no page and no sentence of the site names the chain and the coin that they
// replaced, and nothing says more about Base than is so. verification/bundle-check.mjs --mainnet asks the same of a build.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { settlement } from "@closari/core";
import { BASE, COIN, LAUNCH_STOCKS } from "@closari/core/chain";
import { Glob } from "bun";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { contentSecurityPolicy } from "../../security-headers.mjs";
import { type Live, LiveContext } from "../../src/app/context.ts";
import { type StockAddresses, StockToken } from "../../src/app/RecordParts.tsx";
import TxTracker from "../../src/app/TxTracker.tsx";
import { OFFICIAL_X } from "../../src/links.js";
import { chainFor } from "../../src/live/chains.ts";
import { parseConfig } from "../../src/live/config.ts";
import { formatUsdg } from "../../src/live/format.ts";
import { SENT_TEXT } from "../../src/live/tx/send.ts";
import { launch } from "../../src/markets.js";
import {
  CHAIN_CLOCK,
  CLOSE_DISTANCE,
  COINBASE_TRUST,
  LEFT_OUT_DAYS,
  stockTokens,
  TOKEN_PRICE,
} from "../../src/site-words.js";

const OLD = /[Rr]obinhood|ROBINHOOD|\b4663\b|\b46630\b|\bUSDG|Global Dollar|[Pp]axos|[Bb]lockscout/;
/** Names in the contracts and the API that the site has to call by what they are. */
const IDENTIFIERS = ["USDG", "USDG_MODE_CHANGED"];
const SRC = join(import.meta.dir, "../../src");

const env = {
  VITE_CLOSARI_API_URL: "https://site.invalid/api",
  VITE_CLOSARI_CHAIN_ID: "8453",
  VITE_CLOSARI_RPC_URL: "https://base-rpc.publicnode.com",
  VITE_CLOSARI_RPC_FALLBACK_URL: BASE.publicRpcUrl,
  VITE_CLOSARI_FACTORY: `0x${"11".repeat(20)}`,
};
async function render(extra: Record<string, string>): Promise<Record<string, string>> {
  const clean = Object.entries(process.env).filter(([k]) => !k.startsWith("VITE_"));
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "../render-pages.tsx")], {
    env: { ...Object.fromEntries(clean), ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  if ((await p.exited) !== 0) throw new Error(err);
  return JSON.parse(out);
}
let builds: Record<"paper" | "testnet" | "mainnet", Record<string, string>>;
beforeAll(async () => {
  const [paper, testnet, mainnet] = await Promise.all([
    render({}),
    render({ ...env, VITE_CLOSARI_CHAIN_ID: "31337" }),
    render(env),
  ]);
  builds = { paper, testnet, mainnet };
}, 60_000);

describe("the old chain and the old coin", () => {
  test("are on no public page of any build", () => {
    for (const [build, pages] of Object.entries(builds))
      for (const [route, html] of Object.entries(pages)) {
        // The recovery page tells which function gives the coin's address, and the contracts call it that.
        const text = html.replaceAll("<code>USDG()</code>", "");
        expect([build, route, OLD.exec(text)?.[0]]).toEqual([build, route, undefined]);
      }
  });

  test("are in no string of the site's source, the desk's included", () => {
    const found: string[] = [];
    for (const f of new Glob("**/*.{ts,tsx,js,jsx}").scanSync(SRC)) {
      const code = readFileSync(join(SRC, f), "utf8");
      if (!OLD.test(code)) continue; // parsed only when there is something to look at
      const source = ts.createSourceFile(
        f,
        code,
        ts.ScriptTarget.Latest,
        true,
        /x$/.test(f) ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const visit = (n: ts.Node) => {
        if (
          (ts.isStringLiteralLike(n) || ts.isTemplateLiteralToken(n) || ts.isJsxText(n)) &&
          OLD.test(n.text) &&
          !IDENTIFIERS.includes(n.text) &&
          !n.text.startsWith("`USDG()` on the house pool. The contracts were first written")
        )
          found.push(`${f}: ${n.text.trim().slice(0, 120)}`);
        ts.forEachChild(n, visit);
      };
      visit(source);
    }
    expect(found).toEqual([]);
  });

  test("the X handle is older than the change and is the only name left of it", () => {
    expect(OFFICIAL_X.href).toBe("https://x.com/closari_rh");
  });
});

describe("the mainnet's build", () => {
  const cfg = parseConfig(env);

  test("a wallet gets Base, its explorer and the nodes of the build", () => {
    if (cfg.mode !== "live") throw new Error("expected live");
    const chain = chainFor(cfg);
    expect([chain.id, chain.name, chain.nativeCurrency.symbol]).toEqual([8453, "Base", "ETH"]);
    expect(chain.rpcUrls.default.http).toEqual([
      "https://base-rpc.publicnode.com",
      "https://mainnet.base.org",
    ]);
    expect(chain.blockExplorers?.default.url).toBe("https://basescan.org");
  });

  test("the browser may ask the two nodes and the API and nobody else, and the privacy page names the nodes", () => {
    if (cfg.mode !== "live") throw new Error("expected live");
    const connect = contentSecurityPolicy(cfg, [])
      .split("; ")
      .find((d) => d.startsWith("connect-src"));
    expect(connect).toBe(
      "connect-src 'self' https://site.invalid wss://site.invalid https://base-rpc.publicnode.com https://mainnet.base.org",
    );
    expect(builds.mainnet["/docs/privacy"]).toContain(
      "base-rpc.publicnode.com or, when that one gives no answer, mainnet.base.org.",
    );
  });

  test("the browser asks for no logs: the public nodes of Base refuse or limit them", () => {
    for (const f of new Glob("**/*.{ts,tsx,js,jsx}").scanSync(SRC))
      expect([
        f,
        /getLogs|getContractEvents|watchEvent|watchContractEvent|createEventFilter/.test(
          readFileSync(join(SRC, f), "utf8"),
        ),
      ]).toEqual([f, false]);
  });

  test("a transaction without a receipt yet is shown as sent, with its page on the explorer, and never as failed", () => {
    const hash = `0x${"ab".repeat(32)}` as const;
    for (const status of ["sent", "unknown"] as const) {
      const error = status === "unknown" ? SENT_TEXT : null;
      const steps = [{ id: "1", label: "Buy shares", hash, status, block: null, error }];
      const html = renderToStaticMarkup(
        <LiveContext.Provider value={{ cfg, steps, clearSteps() {} } as unknown as Live}>
          <TxTracker />
        </LiveContext.Provider>,
      );
      expect(html).toContain("Sent, waiting for confirmation");
      expect(html).toContain(`href="https://basescan.org/tx/${hash}"`);
      expect(html).not.toMatch(/fail/i);
    }
  });

  test("the old chain's id builds no live site", () => {
    expect(parseConfig({ ...env, VITE_CLOSARI_CHAIN_ID: "4663" })).toEqual({
      mode: "paper",
      missing: ["VITE_CLOSARI_CHAIN_ID"],
    });
  });

  test("amounts are in the coin of the constants", () => {
    expect(formatUsdg(1_000_000n)).toBe(`1.00 ${COIN.symbol}`);
  });
});

describe("what the site says about the stock tokens and about Base", () => {
  test("the launch's stocks come from the one list", () => {
    expect(launch.tickers).toEqual(LAUNCH_STOCKS.map((s) => s.ticker));
    for (const s of LAUNCH_STOCKS) expect(stockTokens("mainnet")).toContain(s.symbol);
  });

  test("a price is the token's, not the share's: in core's words, in the rules and in the terms", () => {
    expect(TOKEN_PRICE).toBe(settlement.TOKEN_PRICE);
    const said = TOKEN_PRICE.replaceAll("'", "&#x27;");
    for (const pages of Object.values(builds)) expect(pages["/docs/settlement"]).toContain(said);
    for (const b of ["testnet", "mainnet"] as const)
      expect(builds[b]["/docs/terms"]).toContain(said);
  });

  test("what the contracts cannot see: in core's words, in the terms, the rules and before a deposit", () => {
    expect([COINBASE_TRUST, CHAIN_CLOCK, CLOSE_DISTANCE]).toEqual([
      settlement.COINBASE_TRUST,
      settlement.CHAIN_CLOCK,
      settlement.CLOSE_DISTANCE,
    ]);
    const html = (t: string) => t.replaceAll("'", "&#x27;");
    for (const t of [COINBASE_TRUST, CHAIN_CLOCK, CLOSE_DISTANCE])
      for (const [build, pages] of Object.entries(builds)) {
        expect(pages["/docs/settlement"]).toContain(html(t));
        if (build !== "paper") expect(pages["/docs/terms"]).toContain(html(t));
      }
    for (const pages of Object.values(builds))
      for (const t of [COINBASE_TRUST, CHAIN_CLOCK]) expect(pages.faq).toContain(t);
  });

  test("the days that are left out, in core's words", () => {
    expect(LEFT_OUT_DAYS).toBe(settlement.LEFT_OUT_DAYS);
    for (const pages of Object.values(builds))
      expect(pages["/docs/settlement"]).toContain(LEFT_OUT_DAYS.replaceAll("'", "&#x27;"));
  });

  test("Closari's reader contract is called what it is, beside Coinbase's token, and not a token to buy", () => {
    const view = `0x${"11".repeat(20)}` as const;
    const nvda = LAUNCH_STOCKS[0]?.token as `0x${string}`;
    const html = (s: StockAddresses, chainId: number = BASE.id) =>
      renderToStaticMarkup(
        <LiveContext.Provider
          value={{ cfg: { chainId, explorerUrl: BASE.explorerUrl } } as unknown as Live}
        >
          <StockToken s={s} />
        </LiveContext.Provider>,
      );
    const shown = html({ token: view, tokenIsView: true, stockToken: nvda });
    expect(shown).toContain("Token NVDAc, issued by Coinbase: ");
    expect(shown).toContain(`${BASE.explorerUrl}/address/${nvda}`);
    expect(shown).toContain("own reader contract, which is not a token and not for sale");
    expect(shown).toContain(`${BASE.explorerUrl}/address/${view}`);
    // A token that this build does not know gets no name, whatever the API says; a local chain has neither.
    const other = html({ token: view, tokenIsView: true, stockToken: `0x${"22".repeat(20)}` });
    expect(other).not.toContain("Coinbase");
    expect(html({ token: nvda, tokenIsView: false, stockToken: nvda }, 31337)).not.toMatch(
      /Coinbase|reader/,
    );
    expect(builds.mainnet["/docs/terms"]).toContain("there is nothing in it to buy");
  });

  test("only the build for Base runs on it; the others call it a plan", () => {
    expect(builds.mainnet["/"]).toContain("On Base");
    for (const b of ["paper", "testnet"] as const) {
      expect(builds[b]["/"]).toContain("Planned for Base");
      const rest = Object.values(builds[b]).join(" ");
      expect(rest).not.toMatch(/\b(on|live on|deployed on|runs on) Base from|real USDC on Base/i);
    }
  });

  test("nobody is said to stand behind Closari", () => {
    for (const pages of Object.values(builds)) {
      expect(pages["/docs/terms"]).toContain(
        "Base, Coinbase, Circle and Chainlink have neither reviewed nor approved Closari.",
      );
      const all = Object.values(pages).join(" ");
      expect(all).not.toMatch(
        /(approved|reviewed|backed|supported|audited|certified) by (Base|Coinbase|Circle|Chainlink)/i,
      );
    }
  });

  test("the simulation says whose prices it used, and is the launch's: its stocks and its budget", () => {
    for (const pages of Object.values(builds)) {
      const all = Object.values(pages).join(" ").replace(/\s+/g, " ");
      for (const m of all.matchAll(/simulation of 95 past.{0,220}/g))
        expect(m[0]).toContain("on Base (10 August to 23 December 2026)");
      expect(all).toContain("simulation of 95 past");
    }
  });
});
