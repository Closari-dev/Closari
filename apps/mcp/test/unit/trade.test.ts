import { describe, expect, test } from "bun:test";
import { poolCopy } from "@closari/core";
import { getAddress } from "viem";
import {
  ERROR_HINTS,
  FIELD,
  INTENT_NEXT,
  outcomeLabel,
  RELAY_IN_PROGRESS,
  RELAY_UNCERTAIN,
} from "../../src/copy.ts";
import { ALL_TOOLS } from "../../src/tools/index.ts";
import { getPool } from "../../src/tools/protocol.ts";
import { buildClaim, buildTrade, nextStepsFor, relaySignedTrade } from "../../src/tools/trade.ts";
import { isoTime } from "../../src/units.ts";
import {
  BUILD_EIP3009,
  BUILD_PERMIT2,
  CLAIMS,
  INTENT,
  INTENT_RECORD,
  MARKET,
  OWNER,
  RELAY,
  RELAY_REFUSALS,
  relayRow,
  TX_HASH,
} from "../fixtures.ts";
import { tradeRoute } from "../honest.ts";
import { connect, env, structured, textOf } from "../support.ts";

const tools = [buildTrade, relaySignedTrade, buildClaim];
const M = MARKET.address;
const CFG_BUILDER = getAddress("0x00000000000000000000000000000000000000cc");
const BUILDER = "0x00000000000000000000000000000000000000Bb";
const build = (body: unknown, status = 200) => ({
  method: "POST" as const,
  path: "/v1/trades/build",
  status,
  body,
});
const DIRECT =
  "Build the trade again with mode direct and send its approve (when present) and then direct from the owner.";
const GEO = {
  error: {
    code: "GEO_BLOCKED",
    message:
      "New positions cannot be opened from this jurisdiction through this API. Exits stay open.",
  },
};

describe("closari_build_trade", () => {
  test("converts amounts, applies the default builder and passes the gas limit unchanged (D5, D8, D12)", async () => {
    const s = await connect([tradeRoute()], { tools, cfg: { builder: CFG_BUILDER } });
    const r = await s.client.callTool({
      name: "closari_build_trade",
      arguments: { address: M, owner: OWNER, outcome: 1, shares: "100", maxTotal: "63.04" },
    });
    expect(s.calls[0]?.body).toEqual({
      market: M,
      owner: OWNER,
      outcome: 1,
      side: "buy",
      shares: "100000000",
      maxTotal: "63040000",
      builder: CFG_BUILDER,
      mode: "auto",
    });
    const sc = structured<{
      data: { direct: { gas: string }; intentId: string };
      display: Record<string, unknown>;
      nextSteps: string[];
    }>(r);
    expect(sc.data.direct.gas).toBe(BUILD_EIP3009.direct.gas);
    expect(sc.data.intentId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(sc.display).toMatchObject({
      limit: "63.04 USDC",
      total: "62.72 USDC",
      deadline: isoTime(Number(INTENT.deadline)),
    });
    expect(sc.nextSteps[0]).toContain("Sign typedData");
    expect(sc.nextSteps[1]).toContain("closari_relay_signed_trade");
    expect(
      textOf(r).startsWith(
        `Built a buy of 100 shares of outcome 1 (eip3009). Intent ${sc.data.intentId}. ${poolCopy.CONTRACT_REVIEW}\n`,
      ),
    ).toBe(true);
    await s.close();
  });
  test("an explicit builder overrides the default; slippage, deadline and mode pass through", async () => {
    const s = await connect([tradeRoute()], { tools, cfg: { builder: CFG_BUILDER } });
    const r = await s.client.callTool({
      name: "closari_build_trade",
      arguments: {
        address: M,
        owner: OWNER,
        outcome: 1,
        shares: "2.5",
        builder: BUILDER,
        slippageBps: 100,
        deadline: 1_795_610_100,
        mode: "permit2",
      },
    });
    expect(s.calls[0]?.body).toMatchObject({
      shares: "2500000",
      builder: "0x00000000000000000000000000000000000000bb",
      slippageBps: 100,
      deadline: 1_795_610_100,
      mode: "permit2",
    });
    expect(structured<{ nextSteps: string[] }>(r).nextSteps[0]).toContain(
      "Permit2 needs a USDC allowance",
    );
    await s.close();
  });
  test("sells: minNet only, direct steps; wrong limit fields refused before any call", async () => {
    const s = await connect([tradeRoute()], { tools });
    const bad = await s.client.callTool({
      name: "closari_build_trade",
      arguments: { address: M, owner: OWNER, outcome: 1, shares: "1", side: "sell", maxTotal: "1" },
    });
    expect(textOf(bad)).toContain("BAD_INPUT");
    const badBuy = await s.client.callTool({
      name: "closari_build_trade",
      arguments: { address: M, owner: OWNER, outcome: 1, shares: "1", minNet: "1" },
    });
    expect(textOf(badBuy)).toContain("BAD_INPUT");
    expect(s.calls.length).toBe(0);
    const r = await s.client.callTool({
      name: "closari_build_trade",
      arguments: {
        address: M,
        owner: OWNER,
        outcome: 1,
        shares: "100",
        side: "sell",
        minNet: "61.5",
      },
    });
    expect(s.calls[0]?.body).toMatchObject({ side: "sell", minNet: "61500000" });
    expect(structured<{ nextSteps: string[] }>(r).nextSteps).toEqual([
      expect.stringContaining("Sells are never relayed"),
    ]);
    await s.close();
  });
  test("a zero minNet is refused before any call (P1)", async () => {
    const s = await connect([tradeRoute()], { tools });
    const r = await s.client.callTool({
      name: "closari_build_trade",
      arguments: { address: M, owner: OWNER, outcome: 1, shares: "1", side: "sell", minNet: "0" },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("more than zero");
    expect(s.calls.length).toBe(0);
    await s.close();
  });
  test("next steps in the signed modes send the owner back to mode direct, never to approve then direct", () => {
    const e = nextStepsFor(BUILD_EIP3009);
    expect(e.length).toBe(3);
    expect(e[2]).toContain("mode direct");
    expect(e.join(" ")).not.toContain("Permit2 needs");
    const p = nextStepsFor({ ...BUILD_PERMIT2, approve: { to: M, data: "0x", gas: "1" } as never });
    expect(p[0]).toContain("Permit2 needs a USDC allowance");
    expect(p[1]).toContain("Sign typedData");
    expect(p.at(-1)).toContain("closari_build_trade again with mode direct");
    for (const x of [...e, ...p]) expect(x).not.toContain("approve when present, then direct");
    const d = nextStepsFor({ ...BUILD_EIP3009, mode: "direct" });
    expect(d[0]).toContain("approve from the owner when present, then direct");
  });
  test("an unchecked balance adds a step", async () => {
    const s = await connect(
      [tradeRoute((b) => ({ ...b, fundsChecked: false, gasSource: "fallback" }))],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_build_trade",
      arguments: { address: M, owner: OWNER, outcome: 1, shares: "1" },
    });
    expect(structured<{ nextSteps: string[] }>(r).nextSteps.at(-1)).toContain(
      "balance or allowance was short",
    );
    await s.close();
  });
  test("the geofence hint names what the API refuses", () => {
    expect(ERROR_HINTS.GEO_BLOCKED).toStartWith("This applies to buys, relays and pool deposits");
  });

  test("GEO_BLOCKED is plain (D7)", async () => {
    const s = await connect([build(GEO, 451)], { tools });
    const r = await s.client.callTool({
      name: "closari_build_trade",
      arguments: { address: M, owner: OWNER, outcome: 1, shares: "1" },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("GEO_BLOCKED");
    expect(textOf(r)).toContain("selling, claiming and LP withdrawals stay open");
    await s.close();
  });
});

describe("closari_relay_signed_trade", () => {
  test("sends intentId and signature; reports the hash", async () => {
    const s = await connect([{ method: "POST", path: "/v1/trades/relay", body: env(RELAY) }], {
      tools,
    });
    const sig = `0x${"AB".repeat(65)}`;
    const r = await s.client.callTool({
      name: "closari_relay_signed_trade",
      arguments: { intentId: BUILD_EIP3009.intentId, signature: sig },
    });
    expect(s.calls[0]?.body).toEqual({
      intentId: BUILD_EIP3009.intentId.toLowerCase(),
      signature: sig.toLowerCase(),
    });
    expect(textOf(r).startsWith(`Relayed as relay 7: transaction ${RELAY.txHash}.`)).toBe(true);
    const short = await s.client.callTool({
      name: "closari_relay_signed_trade",
      arguments: { intentId: BUILD_EIP3009.intentId, signature: "0x1234" },
    });
    expect(short.isError).toBe(true);
    expect(s.calls.length).toBe(1);
    await s.close();
  });
  test("caps, disabled relay and expiry carry their hints", async () => {
    const cases = [
      ["RELAY_DISABLED", 503, DIRECT],
      ["RELAY_ACCOUNT_CAP", 429, DIRECT],
      ["RELAY_CONNECTION_CAP", 429, DIRECT],
      ["RELAY_GLOBAL_CAP", 429, DIRECT],
      [
        "RELAY_ORDER_TOO_SMALL",
        422,
        "in units of 0.000001 USDC). Build a larger trade, or this one again with mode direct",
      ],
      [
        "RELAY_OWNER_CONTRACT",
        422,
        `has code (a contract or an EIP-7702 wallet), so the relayer refuses it. ${DIRECT}`,
      ],
      ["RELAY_GAS_LIMIT", 422, `needs more gas than the relayer allows. ${DIRECT}`],
      [
        "RELAY_FEE_CAP",
        503,
        "The network fee is above the relayer's cap now. Try again later, or build the trade again with mode direct and send it from the owner.",
      ],
      [
        "INTENT_EXPIRED",
        410,
        "Ask closari_get_intent_status before you build the trade again, and build it only when that says",
      ],
      [
        "USDG_MODE_CHANGED",
        409,
        "Ask closari_get_intent_status before you build the trade again, and build it only when that says",
      ],
    ] as const;
    for (const [code, status, hint] of cases) {
      const s = await connect(
        [
          {
            method: "POST",
            path: "/v1/trades/relay",
            status,
            body: { error: { code, message: "m" } },
          },
        ],
        { tools },
      );
      const r = await s.client.callTool({
        name: "closari_relay_signed_trade",
        arguments: { intentId: BUILD_EIP3009.intentId, signature: `0x${"11".repeat(65)}` },
      });
      expect(textOf(r)).toContain(code);
      expect(textOf(r)).toContain(hint);
      await s.close();
    }
  });
});

describe("relay refusals and idempotent resend (D27, D28)", () => {
  const ARGS = { intentId: BUILD_EIP3009.intentId, signature: `0x${"11".repeat(65)}` };
  const relayErr = (code: string, status: number) => ({
    method: "POST" as const,
    path: "/v1/trades/relay",
    status,
    body: { error: { code, message: "m" } },
  });
  const intentGet = (data: unknown, status = 200) => ({
    method: "GET" as const,
    path: `/v1/intents/${BUILD_EIP3009.intentId.toLowerCase()}`,
    status,
    body: status === 200 ? env(data) : data,
  });
  test("the new relay codes arrive with their code and message", async () => {
    for (const [code, status, message] of RELAY_REFUSALS) {
      const s = await connect(
        [{ method: "POST", path: "/v1/trades/relay", status, body: { error: { code, message } } }],
        { tools },
      );
      const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(`${code}: ${message}`);
      expect(s.calls.length).toBe(1);
      await s.close();
    }
  });
  test("a duplicate that resolves to MINED is a success with duplicate and executed", async () => {
    const rec = { ...INTENT_RECORD, relay: relayRow("mined") };
    const s = await connect([relayErr("RELAY_DUPLICATE", 409), intentGet(rec)], { tools });
    const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
    expect(r.isError).toBeFalsy();
    const t = textOf(r);
    expect(t.startsWith(`Already relayed: intent ${INTENT_RECORD.intentId} is MINED.`)).toBe(true);
    expect(t).toContain(TX_HASH);
    const sc = structured<{
      data: { intentId: string };
      status: string;
      duplicate: boolean;
      executed: boolean;
      nextSteps: string[];
    }>(r);
    expect(sc.status).toBe("MINED");
    expect([sc.duplicate, sc.executed]).toEqual([true, true]);
    expect("alreadyRelayed" in sc).toBe(false);
    expect(sc.data.intentId).toBe(INTENT_RECORD.intentId);
    expect(sc.nextSteps.length).toBe(1);
    expect(s.calls.filter((c) => c.method === "POST").length).toBe(1);
    await s.close();
  });
  test("executed is true only for SENT, MINED and SUPERSEDED", async () => {
    for (const [o, want, executed] of [
      [{ relay: relayRow("sent") }, "SENT", true],
      [{ relay: relayRow("mined") }, "MINED", true],
      [{ relay: relayRow("superseded") }, "SUPERSEDED", true],
      [{ executed: true }, "SUPERSEDED", true],
      [{ relay: relayRow("reverted") }, "REVERTED", false],
      [{ relay: relayRow("dropped") }, "DROPPED", false],
      [{ modeCurrent: false }, "MODE_CHANGED", false],
      [{ deadline: null }, "EXPIRED", false],
      [{}, "BUILT", false],
      [{ relay: relayRow("dropped"), executed: null }, "NOT_KNOWN_YET", null],
      [{ deadline: null, executed: null }, "NOT_KNOWN_YET", null],
    ] as const) {
      const s = await connect(
        [relayErr("RELAY_DUPLICATE", 409), intentGet({ ...INTENT_RECORD, ...o })],
        { tools, now: () => Number(INTENT.deadline) - 50 },
      );
      const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
      expect(r.isError).toBeFalsy();
      const sc = structured<{ status: string; duplicate: boolean; executed: boolean | null }>(r);
      expect([sc.status, sc.duplicate, sc.executed]).toEqual([want, true, executed]);
      await s.close();
    }
  });
  test("I1: a duplicate that gives BUILT says a relay may be in progress and never to send a direct trade", async () => {
    const s = await connect([relayErr("RELAY_DUPLICATE", 409), intentGet(INTENT_RECORD)], {
      tools,
      now: () => Number(INTENT.deadline) - 50,
    });
    const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
    expect(r.isError).toBeFalsy();
    const sc = structured<{ status: string; nextSteps: string[] }>(r);
    expect(sc.status).toBe("BUILT");
    expect(sc.nextSteps).toEqual([RELAY_IN_PROGRESS]);
    expect(sc.nextSteps[0]).toContain("do not send a direct trade");
    expect(sc.nextSteps[0]).toContain("closari_get_intent_status");
    expect(sc.nextSteps).not.toContain(INTENT_NEXT.BUILT);
    await s.close();
  });
  test("a duplicate that did not execute is not reported as already relayed", async () => {
    for (const [o, want] of [
      [{ relay: relayRow("reverted") }, "REVERTED"],
      [{}, "BUILT"],
    ] as const) {
      const s = await connect(
        [relayErr("RELAY_DUPLICATE", 409), intentGet({ ...INTENT_RECORD, ...o })],
        { tools, now: () => Number(INTENT.deadline) - 50 },
      );
      const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
      expect(r.isError).toBeFalsy();
      const t = textOf(r);
      expect(
        t.startsWith(
          `Intent ${INTENT_RECORD.intentId} is ${want}; it was not executed by this relay.`,
        ),
      ).toBe(true);
      expect(t).not.toContain("Already relayed");
      const sc = structured<{
        status: string;
        duplicate: boolean;
        executed: boolean;
        nextSteps: string[];
      }>(r);
      expect([sc.status, sc.duplicate, sc.executed, sc.nextSteps.length]).toEqual([
        want,
        true,
        false,
        1,
      ]);
      await s.close();
    }
  });
  test("a duplicate of which nothing is known yet is not called unexecuted, and says to ask again", async () => {
    const rec = { ...INTENT_RECORD, relay: relayRow("dropped"), executed: null };
    const s = await connect([relayErr("RELAY_DUPLICATE", 409), intentGet(rec)], { tools });
    const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
    expect(textOf(r)).toStartWith(
      `It is not known yet whether intent ${INTENT_RECORD.intentId} was executed.`,
    );
    expect(textOf(r)).not.toContain("was not executed");
    expect(structured<{ nextSteps: string[] }>(r).nextSteps).toEqual([INTENT_NEXT.NOT_KNOWN_YET]);
    await s.close();
  });
  test("a duplicate whose lookup gives NOT_FOUND returns the RELAY_DUPLICATE error", async () => {
    const s = await connect(
      [
        relayErr("RELAY_DUPLICATE", 409),
        intentGet({ error: { code: "NOT_FOUND", message: "m" } }, 404),
      ],
      { tools },
    );
    const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("RELAY_DUPLICATE");
    expect(textOf(r)).toContain(
      "Check closari_get_intent_status for this intent; do not send a direct trade for the same purpose.",
    );
    await s.close();
  });
  test("a timeout on relay says to check the intent status before sending again", async () => {
    const s = await connect([{ method: "POST", path: "/v1/trades/relay", throws: "timeout" }], {
      tools,
    });
    const r = await s.client.callTool({ name: "closari_relay_signed_trade", arguments: ARGS });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("API_TIMEOUT");
    expect(textOf(r)).toContain(
      "If this was a relay, check closari_get_intent_status before sending it again; a signed intent executes at most once.",
    );
    expect(textOf(r)).toContain(RELAY_UNCERTAIN);
    expect(RELAY_UNCERTAIN).toContain("never a direct trade");
    expect(s.calls.length).toBe(1);
    await s.close();
  });
  test("the uncertainty hint is for the relay only", async () => {
    const s = await connect([{ method: "GET", path: "/v1/pool", throws: "timeout" }], {
      tools: [...tools, getPool],
    });
    const r = await s.client.callTool({ name: "closari_get_pool", arguments: {} });
    expect(textOf(r)).toContain("API_TIMEOUT");
    expect(textOf(r)).not.toContain("closari_get_intent_status");
    await s.close();
  });
});

describe("closari_build_claim", () => {
  test("all calls, a total, and the markets filter (D14)", async () => {
    const s = await connect([{ method: "POST", path: "/v1/claims/build", body: env(CLAIMS) }], {
      tools,
    });
    const all = await s.client.callTool({
      name: "closari_build_claim",
      arguments: { account: OWNER },
    });
    expect(s.calls[0]?.body).toEqual({ account: OWNER });
    expect(textOf(all).startsWith("2 claim transactions for 25.00 USDC in total.")).toBe(true);
    const one = await s.client.callTool({
      name: "closari_build_claim",
      arguments: { account: OWNER, markets: ["0x00000000000000000000000000000000000000e5"] },
    });
    const sc = structured<{ data: { calls: unknown[] }; display: { total: string } }>(one);
    expect(sc.data.calls.length).toBe(1);
    expect(sc.display.total).toBe("0.005000 USDC");
    await s.close();
  });
  test("nothing to claim", async () => {
    const s = await connect(
      [{ method: "POST", path: "/v1/claims/build", body: env({ account: OWNER, calls: [] }) }],
      { tools },
    );
    const r = await s.client.callTool({
      name: "closari_build_claim",
      arguments: { account: OWNER },
    });
    expect(textOf(r).startsWith("Nothing is claimable now for this account.")).toBe(true);
    await s.close();
  });
});

describe("outcome indexes, never names (queued item: outcome labels)", () => {
  const buy = (outcome: unknown) => ({
    name: "closari_build_trade",
    arguments: { address: M, owner: OWNER, outcome, shares: "10" },
  });
  test("the field states the convention: ABOVE 1 is above the strike, RANGE by edges below", () => {
    expect(FIELD.outcome).toContain("ABOVE: 1 = the settlement price is strictly above the strike");
    expect(FIELD.outcome).toContain("0 = not above");
    expect(FIELD.outcome).not.toContain("UPDOWN");
    expect(FIELD.outcome).toContain("within 0.5% of the strike voids the market");
    expect(FIELD.outcome).toContain("the index is the number of edges below the price");
    expect(FIELD.outcome).toContain("never a name");
  });
  for (const [kind, meant, word] of [["ABOVE", "yes", "yes, above the strike"]] as const) {
    test(`${kind}: "${meant}" is outcome 1 in the build, and the name "${meant}" is refused by the schema`, async () => {
      expect(outcomeLabel(kind, 1)).toBe(word);
      const s = await connect([tradeRoute()], { tools });
      const r = await s.client.callTool(buy(1));
      expect(r.isError).toBeFalsy();
      expect(s.calls[0]?.body).toMatchObject({ outcome: 1, side: "buy" });
      for (const name of [meant, meant.toUpperCase(), "1"]) {
        const bad = await s.client.callTool(buy(name));
        expect(bad.isError).toBe(true);
        expect(textOf(bad)).toContain("Input validation error");
      }
      expect(s.calls.length).toBe(1);
      await s.close();
    });
  }
  test("no tool input that takes an outcome accepts a name", () => {
    type Field = { safeParse: (v: unknown) => { success: boolean } };
    const withOutcome = ALL_TOOLS.filter((t) => "outcome" in (t.input.shape as object));
    expect(withOutcome.map((t) => t.name).sort()).toEqual(["closari_build_trade", "closari_quote"]);
    for (const t of withOutcome) {
      const f = (t.input.shape as Record<string, Field>).outcome as Field;
      for (const name of ["yes", "no", "up", "down", "bucket 1", "1"])
        expect(f.safeParse(name).success).toBe(false);
      expect(f.safeParse(1).success).toBe(true);
    }
  });
});
