import { lMSRMarketAbi } from "@closari/core";
import { getState, numeric, setState } from "@closari/db";
import { revertName, safeErrorText } from "@closari/service";
import { type Abi, type Hex, parseSignature, recoverTypedDataAddress } from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import {
  eip3009TypedData,
  type Intent,
  type IntentJson,
  intentFromJson,
  intentHash,
  permit2TypedData,
} from "./intent.ts";
import { marketMeta } from "./quote.ts";
import type { Call, TxSender } from "./sender.ts";
import type { UsdgService } from "./usdg.ts";

export const AUTO_PAUSE_REVERTS = 5;
export type RelayInput =
  | { intentId: Hex; signature: Hex }
  | { intent: IntentJson; mode: "eip3009" | "permit2"; signature: Hex };
const b = (h: string) => Buffer.from(h.slice(2), "hex");
/** Statuses that count against the caps (spec adjustment 21). */
const COUNTED = ["sent", "mined", "reverted"];

/** The intent and its hash, or BAD_REQUEST: a client-sent intent can hold values no ABI word can carry. */
function parseIntent(j: IntentJson): { t: Intent; id: Hex } {
  try {
    const t = intentFromJson(j);
    return { t, id: intentHash(t) };
  } catch {
    throw new ApiError("BAD_REQUEST", { field: "intent" });
  }
}

export class RelayService {
  private reverts = 0;
  /** Serialises the duplicate and cap checks with the row insert, so concurrent requests cannot pass a cap. */
  private gate: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: ApiDeps,
    readonly sender: TxSender,
  ) {}

  private get usdg(): UsdgService | undefined {
    return this.deps.services.usdg as UsdgService | undefined;
  }

  /** The env switch (RELAY_ENABLED) and the database flag (relay.paused, set by relay:pause or an auto-pause). */
  async enabled(): Promise<boolean> {
    return (
      this.deps.cfg.relayEnabled &&
      (await getState<boolean>(this.deps.sql, "relay.paused")) !== true
    );
  }

  async pause(reason: string, detail: Record<string, unknown> = {}): Promise<void> {
    await setState(this.deps.sql, "relay.paused", true);
    await this.deps.alerts.raise(
      "relayAutoPaused",
      `relayAutoPaused:${reason}`,
      "warn",
      "relaying paused automatically",
      { reason, ...detail },
    );
  }

  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const p = this.gate.then(f, f);
    this.gate = p.catch(() => {});
    return p;
  }

  /** Spec §8.4 relay steps 1 and 3–8 (step 2, the geofence, is in the procedure). Buys only (D39). */
  async relay(input: RelayInput): Promise<{ relayId: number; txHash: Hex }> {
    const deps = this.deps;
    if (!(await this.enabled())) throw new ApiError("RELAY_DISABLED");
    const sql = deps.sql;
    let parsed: { t: Intent; id: Hex };
    let mode: "eip3009" | "permit2";
    if ("intentId" in input) {
      const [row] = await sql<{ intent: IntentJson; mode: string }[]>`
        select intent, mode from trade_intents where intent_id = ${b(input.intentId)}`;
      if (!row) throw new ApiError("NOT_FOUND", { intentId: input.intentId });
      if (row.mode !== "eip3009" && row.mode !== "permit2")
        throw new ApiError("BAD_REQUEST", {
          field: "intentId",
          issue: "only signed buys are relayed",
        });
      parsed = parseIntent(row.intent);
      mode = row.mode;
    } else {
      parsed = parseIntent(input.intent);
      mode = input.mode;
    }
    const { t, id } = parsed;
    // Only a market the indexer knows: the relayer never pays gas for a call into an arbitrary contract.
    await marketMeta(sql, t.market);
    const head = await deps.chain.head();
    if (BigInt(head.timestamp) >= t.deadline) throw new ApiError("INTENT_EXPIRED");
    const usdg = this.usdg;
    const current = usdg?.eip3009Ready() ? "eip3009" : "permit2";
    if (mode !== current) throw new ApiError("USDG_MODE_CHANGED", { built: mode, now: current });
    const typed =
      mode === "eip3009" && usdg?.domain
        ? eip3009TypedData(usdg.domain, t)
        : permit2TypedData(deps.chainId, deps.contracts.usdg, t);
    const signer = await recoverTypedDataAddress({
      ...typed,
      signature: input.signature,
    } as Parameters<typeof recoverTypedDataAddress>[0]).catch(() => null);
    if (!signer || signer !== t.owner) throw new ApiError("SIGNATURE_INVALID");
    let call: Call;
    try {
      call =
        mode === "eip3009"
          ? (() => {
              const s = parseSignature(input.signature);
              return {
                address: t.market,
                abi: lMSRMarketAbi as Abi,
                functionName: "buyWithAuthorization",
                args: [
                  t,
                  0n,
                  t.deadline,
                  Number(s.v ?? BigInt(27 + (s.yParity ?? 0))),
                  s.r,
                  s.s,
                ] as const,
              };
            })()
          : {
              address: t.market,
              abi: lMSRMarketAbi as Abi,
              functionName: "buyWithPermit2",
              args: [
                t,
                {
                  permitted: { token: deps.contracts.usdg, amount: t.maxTotal },
                  nonce: BigInt(id),
                  deadline: t.deadline,
                },
                input.signature,
              ] as const,
            };
    } catch {
      throw new ApiError("SIGNATURE_INVALID");
    }
    const relayId = await this.exclusive(async () => {
      const [dup] = await sql<{ id: number }[]>`select id from relays where intent_id = ${b(id)}`;
      if (dup) throw new ApiError("RELAY_DUPLICATE", { relayId: Number(dup.id) });
      const day = new Date(deps.now() * 1_000).toISOString().slice(0, 10);
      const [mine] = await sql<{ n: number }[]>`
        select count(*)::int as n from relays
        where account = ${b(t.owner)} and utc_day = ${day} and status in ${sql(COUNTED)}`;
      if ((mine?.n ?? 0) >= deps.cfg.relayPerAccountDay)
        throw new ApiError("RELAY_ACCOUNT_CAP", { perDay: deps.cfg.relayPerAccountDay });
      const [all] = await sql<{ n: number; gas: string }[]>`
        select count(*)::int as n, coalesce(sum(fee_wei), 0)::text as gas from relays
        where utc_day = ${day} and status in ${sql(COUNTED)}`;
      if (
        (all?.n ?? 0) >= deps.cfg.relayDailyMax ||
        (deps.cfg.relayDailyGasWei !== undefined &&
          BigInt(all?.gas ?? "0") >= deps.cfg.relayDailyGasWei)
      )
        throw new ApiError("RELAY_GLOBAL_CAP");
      if (
        deps.cfg.relayMinBalanceWei !== undefined &&
        (await this.sender.balance()) < deps.cfg.relayMinBalanceWei
      ) {
        await this.pause("lowBalance", { relayer: this.sender.address });
        throw new ApiError("RELAY_DISABLED");
      }
      try {
        await deps.client?.simulateContract({ ...call, account: this.sender.address } as never);
      } catch (e) {
        const name = revertName(e);
        if (name === "CorporateActionVisible") throw new ApiError("CORPORATE_ACTION_STOP");
        if (name) throw new ApiError("SIMULATION_REVERTED", { error: name });
        throw e;
      }
      const [row] = await sql<{ id: number }[]>`
        insert into relays (intent_id, account, market, mode, utc_day, status)
        values (${b(id)}, ${b(t.owner)}, ${b(t.market)}, ${mode}, ${day}, 'sent')
        on conflict (intent_id) do nothing returning id`;
      if (!row) throw new ApiError("RELAY_DUPLICATE");
      return Number(row.id);
    });
    let hash: Hex;
    try {
      hash = await this.sender.send(call);
    } catch (e) {
      const name = revertName(e);
      await sql`update relays set status = 'dropped', error_code = ${name ?? "SEND_FAILED"}
        where id = ${relayId}`;
      deps.log("warn", "relay send failed", { relayId, error: safeErrorText(e) });
      throw new ApiError("SIMULATION_REVERTED", { error: name ?? "send failed" });
    }
    await sql`update relays set tx = ${b(hash)} where id = ${relayId}`;
    void this.track(relayId, hash);
    return { relayId, txHash: hash };
  }

  private async track(relayId: number, hash: Hex): Promise<void> {
    try {
      const r = await this.deps.client?.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (!r) return;
      await this.recordOutcome(
        relayId,
        r.status === "success" ? "mined" : "reverted",
        r.gasUsed,
        r.gasUsed * r.effectiveGasPrice,
      );
    } catch (e) {
      this.deps.log("warn", "relay receipt not seen", { relayId, error: safeErrorText(e) });
    }
  }

  /** Counts consecutive reverted relays; the fifth pauses relaying (spec §8.4 kill switch). */
  async recordOutcome(
    relayId: number,
    status: "mined" | "reverted",
    gasUsed: bigint,
    feeWei: bigint,
  ): Promise<void> {
    const sql = this.deps.sql;
    await sql`update relays set status = ${status}, gas_used = ${Number(gasUsed)},
      fee_wei = ${numeric(sql, feeWei)} where id = ${relayId}`;
    if (status === "mined") {
      this.reverts = 0;
      return;
    }
    this.reverts += 1;
    if (this.reverts >= AUTO_PAUSE_REVERTS)
      await this.pause("reverts", { consecutive: this.reverts });
  }
}
