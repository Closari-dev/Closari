// Spec D37: recovery mode end to end on anvil with no Closari API. A day is listed (DeployLocal), the user buys
// directly, the pool's depositor funds an LP, the keeper settles the day from mock Chainlink rounds, and through recovery mode the user reads
// positions, sells on a trading market, claims, and the LP withdraws (queued, instant and the owed payout); the user
// also unstakes. Every transaction the MCP builds is sent with the user's own key. Nothing answers as the API: a
// listener on the API URL counts requests, and none may arrive.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlement,
  settlementOracleAbi,
} from "@closari/core";
import { createKeeper, type Keeper } from "@closari/keeper";
import {
  acct,
  type Chain,
  deployLocal,
  keyOf,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { loadConfig } from "@closari/keeper/config";
import { MockRounds } from "@closari/keeper/mock";
import { discoverAll, jsonLogger, type ServiceContracts } from "@closari/service";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type Address, createWalletClient, erc20Abi, type Hex, http, parseAbi } from "viem";
import { foundry } from "viem/chains";
import { ApiClient } from "../../src/api/client.ts";
import { chainReaderFor } from "../../src/chain/reader.ts";
import { loadMcpConfig } from "../../src/config.ts";
import { ApiBreaker } from "../../src/mode.ts";
import { createServer } from "../../src/server.ts";
import { structured } from "../support.ts";

const HAVE = Bun.which("anvil") !== null && process.env.SKIP_ANVIL !== "1";
const WHY_SKIPPED =
  "mcp recovery e2e skipped: it needs Foundry's anvil on PATH (and SKIP_ANVIL unset) (spec D37)";
// CI runs this suite on purpose: there a skip would hide a broken setup, so it fails instead.
if (!HAVE && process.env.CI) throw new Error(`${WHY_SKIPPED}; CI is set, so this is a failure`);
if (!HAVE) console.warn(WHY_SKIPPED);

const PORT = 18845; // anvil; never 8545
const API_PORT = 18846; // the API URL: a listener that only counts requests
const T0 = 1_795_608_000; // Wed 2026-11-25 12:00 UTC = 07:00 ET (as the keeper e2e)
const DAY = 20782; // that Wednesday, listed by DeployLocal for NVDA
const E6 = 10n ** 6n;
const E18 = 10n ** 18n;
const MAX = 2n ** 255n;
const ENTRY = join(import.meta.dir, "..", "..", "src", "stdio.ts");
const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function setFrozen(address account, bool v)",
]);

const DEPLOYER = acct(0); // also the only account the pool takes deposits from (M9 H3)
const MULTISIG = acct(1); // DeployLocal's distribution multisig: it holds the whole CLSR supply
const FUNDER = acct(3);
const USER = acct(6);
const LP = acct(8);
const RECEIVER = acct(9);
type Account = ReturnType<typeof acct>;
type Sc = { data: Record<string, unknown>; mode: string; [k: string]: unknown };
type Tx = { to: Address; data: Hex; value: string; gas?: string };

/** The minimum a child Bun needs on Windows and elsewhere (as unit/stdio.test.ts). */
const base = () => {
  const out: Record<string, string> = {};
  for (const k of [
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
  ]) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
};

describe.skipIf(!HAVE)("recovery mode on anvil with no API (spec D37)", () => {
  let chain: Chain;
  let c: ServiceContracts;
  let nvda: Address;
  let marketA: Address;
  let marketB: Address;
  let keeper: Keeper;
  let client: Client;
  let closeMcp: () => Promise<void> = async () => {};
  let stdio: StdioClientTransport | undefined;
  let apiListener: ReturnType<typeof Bun.serve> | undefined;
  const apiHits: string[] = [];
  const apiFetches: string[] = [];
  const mcpLog: string[] = [];
  const keeperLog: string[] = [];
  const rounds = new MockRounds();

  const wallet = (a: Account) =>
    createWalletClient({ account: a, chain: foundry, transport: http(chain.rpc) });
  const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
    chain.client.readContract({ address, abi, functionName, args } as never) as Promise<T>;
  async function write(a: Account, address: Address, abi: unknown, fn: string, args: unknown[]) {
    // A fixed limit, as the keeper e2e: anvil's estimate for a buy can fall short.
    const hash = await wallet(a).writeContract({
      address,
      abi,
      functionName: fn,
      args,
      gas: 5_000_000n,
    } as never);
    const r = await chain.client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`${fn} reverted`);
  }
  /** Sends a call the MCP built, from the user's own key: to, data, value 0 and the gas limit when given. */
  async function send(a: Account, tx: Tx) {
    expect(tx.value).toBe("0");
    const hash = await wallet(a).sendTransaction({
      to: tx.to,
      data: tx.data,
      value: 0n,
      ...(tx.gas ? { gas: BigInt(tx.gas) } : {}),
    });
    const r = await chain.client.waitForTransactionReceipt({ hash });
    expect(r.status).toBe("success");
  }
  const usdgOf = (a: Address) => read<bigint>(c.usdg, usdgAbi, "balanceOf", [a]);
  const sharesOf = (m: Address, a: Address, outcome: number) =>
    read<bigint>(m, iLMSRMarketAbi, "shares", [a, outcome]);
  const lpOf = (a: Address) => read<bigint>(c.pool, housePoolAbi, "balanceOf", [a]);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = await client.callTool({ name, arguments: args });
    const sc = structured<Sc>(r);
    // D35: every result, errors included, carries the mode.
    expect(sc.mode).toBe("recovery");
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.content)}`);
    return sc;
  }
  async function refused(name: string, args: Record<string, unknown>) {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).toBe(true);
    const sc = structured<{ error: { code: string }; mode: string }>(r);
    expect(sc.mode).toBe("recovery");
    return sc.error.code;
  }

  /** The keeper e2e's idle loop: ticks until nothing is sent for 24 s of chain time, 6 s between ticks. */
  async function idle(k: Keeper, max = 30) {
    const all: Awaited<ReturnType<Keeper["tick"]>>["results"] = [];
    let quietSince: number | undefined;
    let quiet = false;
    for (let i = 0; i < max + 5 && !quiet; i++) {
      const r = await k.tick();
      all.push(...r.results);
      if (r.results.some((x) => x.status === "sent")) quietSince = undefined;
      else {
        quietSince ??= r.now;
        quiet = r.now - quietSince >= 24;
      }
      if (quiet) break;
      await chain.test.increaseTime({ seconds: 6 });
      await chain.test.mine({ blocks: 1 });
    }
    if (!quiet) throw new Error(`keeper did not go idle\n${keeperLog.slice(-40).join("\n")}`);
    const bad = all
      .filter((r) => r.status === "alert" || r.status === "reverted")
      .map((r) => `${r.action.kind} ${r.errorName} ${r.error}`);
    if (bad.length)
      throw new Error(`keeper alerts\n${bad.join("\n")}\n${keeperLog.slice(-30).join("\n")}`);
    return all;
  }

  beforeAll(async () => {
    apiListener = Bun.serve({
      hostname: "127.0.0.1",
      port: API_PORT,
      fetch: (req) => {
        apiHits.push(new URL(req.url).pathname);
        return new Response("{}", { status: 500 });
      },
    });
    chain = await startAnvil(PORT, T0);
    await chain.at(T0 + 1);
    const factory = await deployLocal(chain.rpc, ["NVDA"]);
    c = await discoverAll(chain.client, factory);
    nvda = (await tickerTokens(chain.client, c.allowList)).NVDA as Address;
    expect(nvda).toBeDefined();

    // Two binary (ABOVE) markets of the listed day.
    const day = await read<{ markets: readonly Address[] }>(
      c.factory,
      marketFactoryAbi,
      "dayInfo",
      [nvda, DAY],
    );
    const binary: Address[] = [];
    for (const m of day.markets) {
      if (m === "0x0000000000000000000000000000000000000000") continue;
      const cfg = await read<{ kind: number; n: number }>(m, iLMSRMarketAbi, "config");
      if (Number(cfg.n) === 2) binary.push(m);
    }
    expect(binary.length).toBeGreaterThanOrEqual(2);
    [marketA, marketB] = binary as [Address, Address];

    for (const a of [USER, DEPLOYER, FUNDER])
      await write(DEPLOYER, c.usdg, usdgAbi, "mint", [a.address, 1_000_000n * E6]);
    await write(FUNDER, c.usdg, usdgAbi, "approve", [c.router, MAX]);
    await write(FUNDER, c.router, feeRouterAbi, "fundBounty", [100n * E6]);

    // The keeper settles the day; it pushes no trader claim (CLAIM_TRADERS=false), so the user claims through the MCP.
    keeper = await createKeeper(
      loadConfig({
        RPC_URL: chain.rpc,
        KEEPER_PRIVATE_KEY: keyOf(4),
        FACTORY_ADDRESS: c.factory,
        MOCK_ROUNDS: "true",
        BOUNTY_CLAIM_MIN: "1",
        LOG_CHUNK_BLOCKS: "5000",
        CLAIM_TRADERS: "false",
      }),
      { rounds, log: jsonLogger((l) => keeperLog.push(l), "debug") },
    );

    // The MCP in recovery mode, in-process: the chain reader from the RPC URL and the factory, start block 0.
    const cfg = loadMcpConfig(
      {
        CLOSARI_MODE: "recovery",
        CLOSARI_RPC_URL: chain.rpc,
        CLOSARI_FACTORY: c.factory,
        CLOSARI_START_BLOCK: "0",
        CLOSARI_API_URL: `http://127.0.0.1:${API_PORT}`,
      },
      "stdio",
    );
    expect(cfg.mode).toBe("recovery");
    const log = jsonLogger((l) => mcpLog.push(l), "debug");
    const api = new ApiClient({
      baseUrl: cfg.apiUrl,
      timeoutMs: cfg.timeoutMs,
      headerNames: cfg.outHeaders,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        apiFetches.push(String(input));
        return fetch(input, init);
      }) as typeof fetch,
    });
    const server = createServer({
      api,
      cfg,
      log,
      chain: chainReaderFor(cfg, log),
      breaker: new ApiBreaker(),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    client = new Client({ name: "recovery-e2e", version: "0" });
    await client.connect(a);
    closeMcp = async () => {
      await client.close();
      await server.close();
    };
  }, 600_000);

  afterAll(async () => {
    await closeMcp().catch(() => {});
    await stdio?.close().catch(() => {});
    await chain?.stop();
    apiListener?.stop(true);
  });

  test("1–2: the user buys directly in two markets and the depositor funds the LP", async () => {
    await write(USER, c.usdg, usdgAbi, "approve", [marketA, MAX]);
    await write(USER, c.usdg, usdgAbi, "approve", [marketB, MAX]);
    const buy = (m: Address, outcome: number, shares: bigint) =>
      write(USER, m, iLMSRMarketAbi, "buy", [outcome, shares, MAX, 2n ** 63n, DEPLOYER.address]);
    // Both outcomes of each market: whatever the close, the user has a winning side to claim.
    await buy(marketA, 1, 20n * E6);
    await buy(marketA, 0, 10n * E6);
    await buy(marketB, 1, 15n * E6);
    await buy(marketB, 0, 5n * E6);
    await write(DEPLOYER, c.usdg, usdgAbi, "approve", [c.pool, MAX]);
    await write(DEPLOYER, c.pool, housePoolAbi, "deposit", [10_000n * E6, LP.address, 0n]);
    expect(await lpOf(LP.address)).toBeGreaterThan(5_000n * E6);
  }, 300_000);

  test("3: the stdio entry with --recovery answers closari_recovery_info from the chain", async () => {
    const out = new Client({ name: "recovery-e2e-stdio", version: "0" });
    stdio = new StdioClientTransport({
      command: process.execPath,
      args: ["run", ENTRY, "--recovery"],
      env: {
        ...base(),
        CLOSARI_RPC_URL: chain.rpc,
        CLOSARI_FACTORY: c.factory,
        CLOSARI_START_BLOCK: "0",
        CLOSARI_API_URL: `http://127.0.0.1:${API_PORT}`,
      },
      stderr: "pipe",
    });
    await out.connect(stdio);
    const r = await out.callTool({
      name: "closari_recovery_info",
      arguments: { account: USER.address },
    });
    expect(r.isError).toBeFalsy();
    const sc = structured<Sc>(r);
    expect(sc.mode).toBe("recovery");
    expect(sc.data.configuredMode).toBe("recovery");
    expect(sc.data.effectiveMode).toBe("recovery");
    expect((sc.data.api as { checked: boolean }).checked).toBe(false);
    const ch = sc.data.chain as {
      reachable: boolean;
      chainId: number;
      contracts: { pool: string };
    };
    expect([ch.reachable, ch.chainId]).toEqual([true, 31337]);
    expect(ch.contracts.pool.toLowerCase()).toBe(c.pool.toLowerCase());
    await out.close();
    stdio = undefined;
  }, 120_000);

  test("4: closari_get_positions shows the user's shares and the LP's pool shares", async () => {
    const p = await call("closari_get_positions", { account: USER.address });
    const pos = p.data.positions as {
      market: string;
      outcome: number;
      shares: string;
      state: string;
    }[];
    const held = (m: Address, o: number) =>
      pos.find((x) => x.market.toLowerCase() === m.toLowerCase() && x.outcome === o)?.shares;
    expect([held(marketA, 1), held(marketA, 0), held(marketB, 1), held(marketB, 0)]).toEqual([
      "20000000",
      "10000000",
      "15000000",
      "5000000",
    ]);
    expect(pos.every((x) => x.state === "TRADING")).toBe(true);
    expect(p.data.claimable).toEqual([]);
    const lp = await call("closari_get_positions", { account: LP.address });
    expect((lp.data.lp as { balance: string }).balance).toBe((await lpOf(LP.address)).toString());
    expect((lp.data.lp as { decimals: number }).decimals).toBe(6);
  }, 120_000);

  test("5: before the halt, a sell built by closari_build_trade is sent directly and the shares drop", async () => {
    // Recovery mode is for exits: a buy is refused, with the mode on the error.
    expect(
      await refused("closari_build_trade", {
        address: marketA,
        owner: USER.address,
        outcome: 1,
        shares: "1",
        side: "buy",
      }),
    ).toBe("RECOVERY_EXITS_ONLY");
    const before = await usdgOf(USER.address);
    const r = await call("closari_build_trade", {
      address: marketA,
      owner: USER.address,
      outcome: 1,
      shares: "5",
      side: "sell",
      mode: "direct",
    });
    const d = r.data as {
      mode: string;
      direct: Tx;
      intent: { minNet: string };
      quote: { total: string };
    };
    expect(d.mode).toBe("direct");
    expect(d.direct.to.toLowerCase()).toBe(marketA.toLowerCase());
    expect(BigInt(d.direct.gas as string)).toBeGreaterThan(0n);
    await send(USER, d.direct);
    expect(await sharesOf(marketA, USER.address, 1)).toBe(15n * E6);
    const got = (await usdgOf(USER.address)) - before;
    expect(got).toBe(BigInt(d.quote.total)); // nothing moved between the build and the send
    expect(got).toBeGreaterThanOrEqual(BigInt(d.intent.minNet));
  }, 120_000);

  test("8, queued part, before the close: a queued LP withdrawal is sent; its receiver is then frozen", async () => {
    const before = await lpOf(LP.address);
    const r = await call("closari_build_lp_withdraw", {
      owner: LP.address,
      shares: "2000",
      kind: "queued",
      receiver: RECEIVER.address,
    });
    const d = r.data as { kind: string; call: Tx; shares: string };
    expect([d.kind, d.shares]).toEqual(["requestWithdraw", (2_000n * E6).toString()]);
    await send(LP, d.call);
    expect(before - (await lpOf(LP.address))).toBe(2_000n * E6);
    // A frozen receiver makes the queue keep the payout owed: closari_build_lp_claim then has something to build.
    await write(DEPLOYER, c.usdg, usdgAbi, "setFrozen", [RECEIVER.address, true]);
  }, 120_000);

  const session = () =>
    read<{ openTs: bigint; closeTs: bigint }>(c.calendar, exchangeCalendarAbi, "session", [DAY]);

  test("5b: from the open until the result a sell is refused, and the positions wait", async () => {
    await chain.at(Number((await session()).openTs));
    const sell = { address: marketA, owner: USER.address, outcome: 1, shares: "1", side: "sell" };
    expect(await refused("closari_build_trade", sell)).toBe("MARKET_HALTED");
    const p = await call("closari_get_positions", { account: USER.address });
    const shown = (p.display as { positions: { state: string; openForTrading: boolean }[] })
      .positions;
    expect(shown.map((x) => [x.state, x.openForTrading])).toEqual(
      Array.from({ length: 4 }, () => ["TRADING", false]),
    );
    expect(p.data.claimable).toEqual([]);
  }, 120_000);

  test("6: the keeper closes and settles the day; the queue is processed into an owed payout", async () => {
    const s = await session();
    await chain.at(Number(s.closeTs) + settlement.SETTLE_DELAY + 5);
    await idle(keeper);
    const close = await read<{ final_: boolean }>(c.oracle, settlementOracleAbi, "closeResult", [
      nvda,
      DAY,
    ]);
    expect(close.final_).toBe(true);
    for (const m of [marketA, marketB]) {
      expect(await read<number>(m, iLMSRMarketAbi, "state")).not.toBe(0);
      expect(await read<bigint>(m, iLMSRMarketAbi, "claimable", [USER.address])).toBeGreaterThan(
        0n,
      );
    }
    expect(await read<bigint>(c.pool, housePoolAbi, "tradedLiveMarkets")).toBe(0n);
    expect(
      await read<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [RECEIVER.address]),
    ).toBeGreaterThan(0n);
  }, 600_000);

  test("7: closari_build_claim gives one claim per market; sent, the user's USDG rises by the claimable amount", async () => {
    const onChain = [
      await read<bigint>(marketA, iLMSRMarketAbi, "claimable", [USER.address]),
      await read<bigint>(marketB, iLMSRMarketAbi, "claimable", [USER.address]),
    ];
    const p = await call("closari_get_positions", { account: USER.address });
    const pos = p.data.positions as { state: string }[];
    expect(pos.every((x) => x.state !== "TRADING")).toBe(true);
    expect((p.data.claimable as unknown[]).length).toBe(2);
    // A sell after the result is refused as well.
    expect(
      await refused("closari_build_trade", {
        address: marketB,
        owner: USER.address,
        outcome: 1,
        shares: "1",
        side: "sell",
      }),
    ).toBe("MARKET_NOT_TRADING");

    const r = await call("closari_build_claim", { account: USER.address });
    const calls = (r.data as { calls: (Tx & { market: string; amount: string })[] }).calls;
    expect(calls.map((x) => x.market.toLowerCase()).sort()).toEqual(
      [marketA, marketB].map((m) => m.toLowerCase()).sort(),
    );
    const total = calls.reduce((s, x) => s + BigInt(x.amount), 0n);
    expect(total).toBe((onChain[0] as bigint) + (onChain[1] as bigint));
    const before = await usdgOf(USER.address);
    for (const x of calls) await send(USER, x);
    expect((await usdgOf(USER.address)) - before).toBe(total);
    for (const m of [marketA, marketB])
      expect(await read<bigint>(m, iLMSRMarketAbi, "claimable", [USER.address])).toBe(0n);
    const again = await call("closari_build_claim", { account: USER.address });
    expect((again.data as { calls: unknown[] }).calls).toEqual([]);
  }, 120_000);

  test("8, instant part: an instant LP withdrawal is sent: LP shares drop and USDG rises by the quote", async () => {
    const shares = 1_000n * E6;
    const lpBefore = await lpOf(LP.address);
    const usdgBefore = await usdgOf(LP.address);
    const r = await call("closari_build_lp_withdraw", {
      owner: LP.address,
      shares: "1000",
      kind: "instant",
    });
    const d = r.data as { kind: string; call: Tx; minAssets: string; quote: { assets: string } };
    expect(d.kind).toBe("withdrawInstant");
    await send(LP, d.call);
    expect(lpBefore - (await lpOf(LP.address))).toBe(shares);
    const got = (await usdgOf(LP.address)) - usdgBefore;
    expect(got).toBe(BigInt(d.quote.assets));
    expect(got).toBeGreaterThanOrEqual(BigInt(d.minAssets));
  }, 120_000);

  test("8, LP claim: closari_build_lp_claim builds claimWithdrawal for the owed payout; sent, the receiver is paid", async () => {
    await write(DEPLOYER, c.usdg, usdgAbi, "setFrozen", [RECEIVER.address, false]);
    const owed = await read<bigint>(c.pool, housePoolAbi, "owedWithdrawal", [RECEIVER.address]);
    const r = await call("closari_build_lp_claim", { receiver: RECEIVER.address });
    const d = r.data as { owedWithdrawal: string; call: { kind: string; call: Tx } };
    expect([d.owedWithdrawal, d.call.kind]).toEqual([owed.toString(), "claimWithdrawal"]);
    const before = await usdgOf(RECEIVER.address);
    await send(LP, d.call.call); // anyone may push it; the payout goes to the receiver
    expect((await usdgOf(RECEIVER.address)) - before).toBe(owed);
    const again = await call("closari_build_lp_claim", { receiver: RECEIVER.address });
    expect(again.data.owedWithdrawal).toBe("0");
  }, 120_000);

  test("9: closari_build_unstake builds unstake; sent, the CLSR comes back", async () => {
    await write(MULTISIG, c.clsr as Address, erc20Abi, "transfer", [USER.address, 5_000n * E18]);
    await write(USER, c.clsr as Address, erc20Abi, "approve", [c.staking, MAX]);
    await write(USER, c.staking, clsrStakingAbi, "stake", [5_000n * E18]);
    const r = await call("closari_build_unstake", { account: USER.address, amount: "1500" });
    const d = r.data as { amount: string; decimals: number; call: Tx; stake: { pending: string } };
    expect([d.amount, d.decimals, d.stake.pending]).toEqual([
      (1_500n * E18).toString(),
      18,
      (5_000n * E18).toString(),
    ]);
    const before = await read<bigint>(c.clsr as Address, erc20Abi, "balanceOf", [USER.address]);
    await send(USER, d.call);
    expect(
      (await read<bigint>(c.clsr as Address, erc20Abi, "balanceOf", [USER.address])) - before,
    ).toBe(1_500n * E18);
    const [pending] = await read<readonly [bigint, bigint]>(
      c.staking,
      clsrStakingAbi,
      "pendingOf",
      [USER.address],
    );
    expect(pending).toBe(3_500n * E18);
  }, 120_000);

  test("10: closari_recovery_info shows the exits left; the API was never called and no log holds the RPC URL", async () => {
    const r = await call("closari_recovery_info", { account: USER.address });
    const acc = r.data.account as { claimable: unknown[]; staking: { pending: string } };
    expect(acc.claimable).toEqual([]);
    expect(acc.staking.pending).toBe((3_500n * E18).toString());
    expect(apiFetches).toEqual([]);
    expect(apiHits).toEqual([]);
    expect(mcpLog.length).toBeGreaterThan(0);
    expect(mcpLog.some((l) => l.includes(`:${PORT}`))).toBe(false);
  }, 120_000);
});
