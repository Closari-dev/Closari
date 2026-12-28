import { describe, expect, test } from "bun:test";
import { INTENT_NEXT } from "../../src/copy.ts";
import { getAccount } from "../../src/tools/account.ts";
import {
  buildLpClaim,
  getIntentStatus,
  type IntentStatus,
  intentStatusOf,
} from "../../src/tools/recovery.ts";
import {
  ACCOUNT_LP,
  INTENT_DEADLINE,
  INTENT_ID,
  INTENT_RECORD,
  OWNER,
  POOL_CLAIM,
  relayRow,
  TX_HASH,
} from "../fixtures.ts";
import { connect, env, structured, textOf } from "../support.ts";

const NOW = INTENT_DEADLINE - 50;
const rec = (o: Record<string, unknown>) => ({ ...INTENT_RECORD, ...o }) as never;

describe("intentStatusOf (spec §8a, first match wins)", () => {
  const cases: [string, Record<string, unknown>, IntentStatus][] = [
    ["mined", { relay: relayRow("mined") }, "MINED"],
    ["mined beats executed", { relay: relayRow("mined"), executed: true }, "MINED"],
    ["sent", { relay: relayRow("sent") }, "SENT"],
    ["reverted", { relay: relayRow("reverted") }, "REVERTED"],
    ["relay superseded", { relay: relayRow("superseded") }, "SUPERSEDED"],
    ["executed, no relay row", { executed: true }, "SUPERSEDED"],
    ["executed beats dropped", { relay: relayRow("dropped", null), executed: true }, "SUPERSEDED"],
    ["dropped", { relay: relayRow("dropped", null) }, "DROPPED"],
    [
      "dropped beats mode change",
      { relay: relayRow("dropped", null), modeCurrent: false },
      "DROPPED",
    ],
    ["mode changed", { modeCurrent: false }, "MODE_CHANGED"],
    ["mode changed beats expiry", { modeCurrent: false, deadline: 1 }, "MODE_CHANGED"],
    ["built, modeCurrent null", { modeCurrent: null, executed: null }, "BUILT"],
    ["built", {}, "BUILT"],
    // The API does not know yet whether the nonce was used: nothing that would lead to a second order.
    ["dropped, not known", { relay: relayRow("dropped", null), executed: null }, "NOT_KNOWN_YET"],
    ["reverted, not known", { relay: relayRow("reverted"), executed: null }, "NOT_KNOWN_YET"],
    ["mode changed, not known", { modeCurrent: false, executed: null }, "NOT_KNOWN_YET"],
    ["expired, not known", { deadline: 1, executed: null }, "NOT_KNOWN_YET"],
    ["purged, not known", { deadline: null, stored: false, executed: null }, "NOT_KNOWN_YET"],
    ["mined, not known", { relay: relayRow("mined"), executed: null }, "MINED"],
    ["sent, not known", { relay: relayRow("sent"), executed: null }, "SENT"],
    // An order that its owner sends has no nonce to ask for: the API never knows it.
    ["direct, expired", { mode: "direct", deadline: 1, executed: null }, "EXPIRED"],
    ["direct, built", { mode: "direct", executed: null }, "BUILT"],
  ];
  for (const [name, o, want] of cases)
    test(name, () => expect(intentStatusOf(rec(o), NOW)).toBe(want));
  test("the deadline boundary: at it is EXPIRED, one second before is BUILT", () => {
    expect(intentStatusOf(rec({}), INTENT_DEADLINE)).toBe("EXPIRED");
    expect(intentStatusOf(rec({}), INTENT_DEADLINE + 1)).toBe("EXPIRED");
    expect(intentStatusOf(rec({}), INTENT_DEADLINE - 1)).toBe("BUILT");
  });
  test("a purged record (deadline null, stored false): EXPIRED with no relay row; the relay row decides first", () => {
    const purged = { deadline: null, stored: false };
    expect(intentStatusOf(rec(purged), NOW)).toBe("EXPIRED");
    expect(intentStatusOf(rec({ ...purged, relay: relayRow("mined") }), NOW)).toBe("MINED");
    expect(intentStatusOf(rec({ ...purged, executed: true }), NOW)).toBe("SUPERSEDED");
    expect(intentStatusOf(rec({ ...purged, modeCurrent: false }), NOW)).toBe("MODE_CHANGED");
  });
  test("the purged record parses through the client schema", async () => {
    const s = await connect([
      {
        method: "GET",
        path: `/v1/intents/${INTENT_ID}`,
        body: env({ ...INTENT_RECORD, deadline: null, stored: false, relay: relayRow("mined") }),
      },
    ]);
    const r = await s.client.callTool({
      name: "closari_get_intent_status",
      arguments: { intentId: INTENT_ID },
    });
    expect(r.isError).toBeFalsy();
    expect(structured(r).status).toBe("MINED");
    await s.close();
  });
  test("every status has a next step", () => {
    for (const s of [
      "BUILT",
      "SENT",
      "MINED",
      "REVERTED",
      "DROPPED",
      "SUPERSEDED",
      "MODE_CHANGED",
      "EXPIRED",
      "NOT_KNOWN_YET",
      "UNKNOWN",
    ] as const)
      expect(INTENT_NEXT[s].length).toBeGreaterThan(10);
    expect(INTENT_NEXT.SUPERSEDED).toBe(
      "This intent's nonce was used elsewhere (by another sender or a cancellation); do not send it again. Check closari_get_positions for the owner.",
    );
    expect(INTENT_NEXT.MODE_CHANGED).toBe("Build the trade again; the signing mode changed.");
    expect(INTENT_NEXT.REVERTED).toBe(
      "Nothing was traded and the owner paid no gas. Never send this intent again: build a new trade (a new intent) if the market still trades.",
    );
  });
  test("NOT_KNOWN_YET says to wait and ask again, never to build", () => {
    expect(INTENT_NEXT.NOT_KNOWN_YET).toStartWith(
      "It is not known yet whether this intent was executed. Do not build a new trade for the same purpose yet: ask closari_get_intent_status again in some seconds.",
    );
    expect(INTENT_NEXT.EXPIRED).toContain("closari_get_positions");
  });
  test("I1: BUILT never suggests a direct send: it says to resend the same intent, never a direct trade", () => {
    expect(INTENT_NEXT.BUILT).toBe(
      "Sign and relay it. If it may already have been sent to the relay, send the same intent and signature again (it executes at most once), never a direct trade.",
    );
    const t = INTENT_NEXT.BUILT.toLowerCase();
    expect(t).not.toContain("send direct");
    expect(t).not.toContain("mode direct");
    expect(t).not.toContain("from the owner");
    expect(t.replace("never a direct trade", "")).not.toContain("direct");
  });
});

describe("closari_get_intent_status", () => {
  const route = (body: unknown, status = 200) => ({
    method: "GET" as const,
    path: `/v1/intents/${INTENT_ID}`,
    status,
    body,
  });
  const call = (s: Awaited<ReturnType<typeof connect>>) =>
    s.client.callTool({
      name: "closari_get_intent_status",
      arguments: { intentId: INTENT_ID.toUpperCase().replace("0X", "0x") },
    });
  const tools = [getIntentStatus, buildLpClaim];

  test("reports status, tx hash and the next step; uses the injected clock", async () => {
    const s = await connect([route(env({ ...INTENT_RECORD, relay: relayRow("sent") }))], {
      tools,
      now: () => NOW,
    });
    const r = await call(s);
    expect(r.isError).toBeFalsy();
    expect(textOf(r).startsWith(`Intent ${INTENT_ID}: SENT. Transaction ${TX_HASH}.`)).toBe(true);
    const sc = structured<{ status: string; nextSteps: string[]; data: { intentId: string } }>(r);
    expect(sc.status).toBe("SENT");
    expect(sc.nextSteps).toEqual([INTENT_NEXT.SENT]);
    await s.close();
  });
  test("BUILT before the deadline and EXPIRED at it, from the same record", async () => {
    for (const [now, want] of [
      [NOW, "BUILT"],
      [INTENT_DEADLINE, "EXPIRED"],
    ] as const) {
      const s = await connect([route(env(INTENT_RECORD))], { tools, now: () => now });
      const r = await call(s);
      expect(textOf(r).startsWith(`Intent ${INTENT_ID}: ${want}.\n`)).toBe(true);
      await s.close();
    }
  });
  test("NOT_FOUND is a success with UNKNOWN", async () => {
    const s = await connect([route({ error: { code: "NOT_FOUND", message: "m" } }, 404)], {
      tools,
      now: () => NOW,
    });
    const r = await call(s);
    expect(r.isError).toBeFalsy();
    const sc = structured<{ status: string; data: unknown; nextSteps: string[] }>(r);
    expect(sc.status).toBe("UNKNOWN");
    expect(sc.data).toEqual({ intentId: INTENT_ID });
    expect(sc.nextSteps).toEqual([INTENT_NEXT.UNKNOWN]);
    expect(textOf(r).startsWith(`Intent ${INTENT_ID}: UNKNOWN.`)).toBe(true);
    await s.close();
  });
  test("other API errors stay errors", async () => {
    const s = await connect([route({ error: { code: "RATE_LIMITED", message: "m" } }, 429)], {
      tools,
    });
    expect((await call(s)).isError).toBe(true);
    await s.close();
  });
});

describe("closari_build_lp_claim (D29)", () => {
  const tools = [getIntentStatus, buildLpClaim];
  const acct = (body: unknown) => ({
    method: "GET" as const,
    path: `/v1/accounts/${OWNER}`,
    body: env(body),
  });
  const pool = { method: "POST" as const, path: "/v1/pool/build", body: env(POOL_CLAIM) };
  const run = (s: Awaited<ReturnType<typeof connect>>) =>
    s.client.callTool({
      name: "closari_build_lp_claim",
      arguments: { receiver: OWNER.toLowerCase() },
    });

  test("owed above zero gives the claimWithdrawal call", async () => {
    const s = await connect([acct(ACCOUNT_LP("25000000")), pool], { tools });
    const r = await run(s);
    expect(r.isError).toBeFalsy();
    const post = s.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ kind: "claimWithdrawal", receiver: OWNER });
    expect(textOf(r).startsWith(`25.00 USDC LP payout owed; send claimWithdrawal(${OWNER}).`)).toBe(
      true,
    );
    const sc = structured<{
      data: { receiver: string; owedWithdrawal: string; call: unknown };
      display: { owed: string };
      nextSteps: string[];
    }>(r);
    expect(sc.data.owedWithdrawal).toBe("25000000");
    expect(sc.data.receiver).toBe(OWNER);
    expect(sc.data.call).toEqual(POOL_CLAIM);
    expect(sc.display.owed).toBe("25.00 USDC");
    expect(sc.nextSteps).toEqual([
      "Send the call from any account; the payout goes to the receiver.",
    ]);
    await s.close();
  });
  test("owed zero: no pool build", async () => {
    const s = await connect([acct(ACCOUNT_LP("0")), pool], { tools });
    const r = await run(s);
    expect(textOf(r).startsWith("No LP payout is owed to this receiver.")).toBe(true);
    expect(s.calls.some((c) => c.method === "POST")).toBe(false);
    const sc = structured<{ data: unknown; nextSteps?: string[] }>(r);
    expect(sc.data).toEqual({ receiver: OWNER, owedWithdrawal: "0", queuedRequests: [] });
    expect(sc.nextSteps).toBeUndefined();
    await s.close();
  });
  test("a payload without lp is API_BAD_RESPONSE here, while closari_get_account still works", async () => {
    const s = await connect([acct({ account: OWNER, pnl: [] })], {
      tools: [...tools, getAccount],
    });
    const r = await run(s);
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("API_BAD_RESPONSE");
    const a = await s.client.callTool({
      name: "closari_get_account",
      arguments: { account: OWNER },
    });
    expect(a.isError).toBeFalsy();
    await s.close();
  });
  test("owed zero with queued requests adds the queue step", async () => {
    const q = [{ id: 1 }];
    const s = await connect([acct(ACCOUNT_LP("0", q)), pool], { tools });
    const r = await run(s);
    const sc = structured<{ data: { queuedRequests: unknown[] }; nextSteps: string[] }>(r);
    expect(sc.data.queuedRequests).toEqual(q);
    expect(sc.nextSteps).toEqual([
      "Queued withdrawal requests are processed in order by the pool; check again later.",
    ]);
    expect(s.calls.some((c) => c.method === "POST")).toBe(false);
    await s.close();
  });
});
