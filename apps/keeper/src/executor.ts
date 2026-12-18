import { HermesAuthError, HermesError } from "@closari/hermes";
import { type Abi, type Address, type Hex, parseEventLogs } from "viem";
import {
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  mockAggregatorAbi,
  pythFeeAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  withErrors,
} from "./abis.ts";
import type { AlertSink } from "./alerts.ts";
import type { Clients, Contracts } from "./chain.ts";
import { findRound, latestRound } from "./chainlink.ts";
import type { KeeperConfig } from "./config.ts";
import { BENIGN, classify, revertName } from "./errors.ts";
import type { Logger } from "./log.ts";
import type { Action } from "./planner.ts";
import type { PriceSource } from "./prices/source.ts";
import type { DaySnap, Snapshot } from "./snapshot.ts";
import { CL_FRESH } from "./time.ts";

export type ExecStatus = "sent" | "skipped" | "retry" | "alert" | "reverted";
export type ExecResult = {
  action: Action;
  status: ExecStatus;
  hash?: Hex;
  gasUsed?: bigint;
  error?: string;
  errorName?: string;
  /** Deferral events in the receipt (a payout USDG refused again). */
  deferred?: number;
  /** claimMany only: the accounts of the market's ClaimDeferred events (backed off per account). */
  deferredAccounts?: Address[];
  /** processQueue only: the WithdrawProcessed events in the receipt (0: the queue did not move). */
  processed?: number;
  /** Skipped because no update exists for the tier asked. */
  noPrice?: boolean;
};

export type ExecutorDeps = {
  clients: Clients;
  contracts: Contracts;
  prices: PriceSource;
  log: Logger;
  alerts: AlertSink;
  cfg: KeeperConfig;
};

type Call = {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
};
type Receipt = { status: string; gasUsed: bigint; logs: unknown[]; hash: Hex };

/** viem's generics want literal ABIs; the executor builds calls at run time, so it talks to the clients loosely. */
type Loose = {
  simulateContract(p: Record<string, unknown>): Promise<{ request: Record<string, unknown> }>;
  estimateContractGas(p: Record<string, unknown>): Promise<bigint>;
  readContract(p: Record<string, unknown>): Promise<unknown>;
  waitForTransactionReceipt(p: { hash: Hex; timeout: number }): Promise<Omit<Receipt, "hash">>;
  estimateFeesPerGas(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
};
type LooseWallet = { writeContract(p: Record<string, unknown>): Promise<Hex> };

const CLAIM_DEFERRED = iLMSRMarketAbi.filter(
  (i) => i.type === "event" && i.name === "ClaimDeferred",
) as Abi;
const DEFERRED_EVENTS = [
  ...housePoolAbi.filter((i) => i.type === "event" && i.name === "WithdrawDeferred"),
  ...feeRouterAbi.filter((i) => i.type === "event" && i.name === "PayoutDeferred"),
  ...CLAIM_DEFERRED,
] as Abi;

const WITHDRAW_PROCESSED = housePoolAbi.filter(
  (i) => i.type === "event" && i.name === "WithdrawProcessed",
) as Abi;

/** The accounts of `market`'s ClaimDeferred events in a receipt. */
function claimDeferredAccounts(logs: unknown[], market: Address): Address[] {
  return parseEventLogs({ abi: CLAIM_DEFERRED, logs: logs as never })
    .filter((l) => l.address.toLowerCase() === market.toLowerCase())
    .map((l) => (l.args as { account: Address }).account);
}

class NoPrice extends Error {}

export class Executor {
  private readonly c: Loose;
  private readonly w: LooseWallet;

  constructor(private readonly d: ExecutorDeps) {
    this.c = d.clients.client as unknown as Loose;
    this.w = d.clients.wallet as unknown as LooseWallet;
  }

  async run(a: Action, s: Snapshot): Promise<ExecResult> {
    try {
      const call = await this.build(a, s);
      const receipt = await this.send(call, a);
      if (receipt.status !== "success") {
        // Lost a race inside the block (the other keeper's transaction landed first): not an alert.
        const benign = await this.benignNow(call);
        if (benign)
          return {
            action: a,
            status: "skipped",
            hash: receipt.hash,
            gasUsed: receipt.gasUsed,
            error: "reverted: the state moved on",
            errorName: benign,
          };
        this.d.alerts.raise(`reverted:${a.kind}`, "keeper transaction reverted", {
          action: a.kind,
          hash: receipt.hash,
        });
        return { action: a, status: "reverted", hash: receipt.hash, gasUsed: receipt.gasUsed };
      }
      const deferred = parseEventLogs({ abi: DEFERRED_EVENTS, logs: receipt.logs as never }).length;
      const res: ExecResult = {
        action: a,
        status: "sent",
        hash: receipt.hash,
        gasUsed: receipt.gasUsed,
        deferred,
      };
      if (a.kind === "claimMany")
        res.deferredAccounts = claimDeferredAccounts(receipt.logs, a.market);
      if (a.kind === "processQueue")
        res.processed = parseEventLogs({
          abi: WITHDRAW_PROCESSED,
          logs: receipt.logs as never,
        }).filter((l) => l.address.toLowerCase() === this.d.contracts.pool.toLowerCase()).length;
      return res;
    } catch (e) {
      if (e instanceof NoPrice)
        return { action: a, status: "skipped", noPrice: true, error: "no update for the tier" };
      const k = classify(e);
      if (e instanceof HermesAuthError)
        this.d.alerts.raise("hermes:auth", k.message, { status: e.status });
      else if (e instanceof HermesError)
        this.d.alerts.raise("hermes:error", k.message, { status: e.status });
      else if (k.cls === "alert")
        this.d.alerts.raise(`action:${a.kind}:${k.name ?? "unknown"}`, "keeper action failed", {
          action: a,
          error: k.message,
          errorName: k.name,
        });
      return {
        action: a,
        status: k.cls === "benign" ? "skipped" : k.cls,
        error: k.message,
        errorName: k.name,
      };
    }
  }

  private day(s: Snapshot, token: Address, dayId: number): DaySnap {
    const d = s.days.find((x) => x.token === token && x.dayId === dayId);
    if (!d) throw new Error(`day ${token}/${dayId} not in the snapshot`);
    return d;
  }

  private fee(updateData: Hex[]): Promise<bigint> {
    return this.c.readContract({
      address: this.d.contracts.pyth,
      abi: pythFeeAbi,
      functionName: "getUpdateFee",
      args: [updateData],
    }) as Promise<bigint>;
  }

  private async build(a: Action, s: Snapshot): Promise<Call> {
    const k = this.d.contracts;
    const oracle = (functionName: string, args: readonly unknown[], value?: bigint): Call => ({
      address: k.oracle,
      abi: settlementOracleAbi,
      functionName,
      args,
      value,
    });
    switch (a.kind) {
      case "recordOpen":
      case "submitClose": {
        const d = this.day(s, a.token, a.dayId);
        const side = a.kind === "recordOpen" ? "open" : "close";
        const anchor = side === "open" ? d.openTs : d.closeTs;
        const choice = await this.d.prices.select({
          token: a.token,
          pythId: d.pythId,
          side,
          anchor,
          minTier: a.minTier,
          refPrice8: d.refPrice8,
        });
        if (!choice) throw new NoPrice();
        const value = await this.fee(choice.updateData);
        if (a.kind === "recordOpen")
          return oracle("recordOpen", [a.token, a.dayId, choice.tier, choice.updateData], value);
        if (this.d.prices.kind === "mock" && choice.price8 !== undefined)
          await this.ensureMockRound(d, choice.price8);
        const round = await findRound(this.d.clients.client, d.clFeed, d.closeTs);
        return oracle(
          "submitClose",
          [a.token, a.dayId, choice.tier, choice.updateData, round?.roundId ?? 0n],
          value,
        );
      }
      case "finalizeOpen":
      case "voidNoOpen":
      case "finalizeClose":
      case "voidExpired":
        return oracle(a.kind, [a.token, a.dayId]);
      case "settle":
        return oracle("settleMarkets", [a.token, a.dayId, 0n, BigInt(a.count)]);
      case "distribute":
        return {
          address: k.router,
          abi: feeRouterAbi,
          functionName: "distribute",
          args: [a.market],
        };
      case "sweep":
        return { address: a.market, abi: iLMSRMarketAbi, functionName: "sweep", args: [] };
      case "processQueue":
        return {
          address: k.pool,
          abi: housePoolAbi,
          functionName: "processQueue",
          args: [BigInt(a.maxItems)],
        };
      case "listDay":
        return this.listDayCall(a.token, a.dayId, s);
      case "claimBounty":
        return {
          address: k.router,
          abi: feeRouterAbi,
          functionName: "claimBounty",
          args: [s.keeper],
        };
      case "claimTreasury":
        return { address: k.router, abi: feeRouterAbi, functionName: "claimTreasury", args: [] };
      case "claimWithdrawal":
        return {
          address: k.pool,
          abi: housePoolAbi,
          functionName: "claimWithdrawal",
          args: [a.receiver],
        };
      case "claimMany":
        return {
          address: a.market,
          abi: iLMSRMarketAbi,
          functionName: "claimMany",
          args: [a.accounts],
        };
    }
  }

  /** listDay with no reference update first; on ReferenceUpdateRequired, once more with a fresh update (§5.6). */
  private async listDayCall(token: Address, dayId: number, s: Snapshot): Promise<Call> {
    const call: Call = {
      address: this.d.contracts.factory,
      abi: marketFactoryAbi,
      functionName: "listDay",
      args: [token, dayId, []],
      value: 0n,
    };
    try {
      await this.simulate(call);
      return call;
    } catch (e) {
      if (revertName(e) !== "ReferenceUpdateRequired") throw e;
    }
    const last = [...s.days].reverse().find((d) => d.token === token);
    const pythId =
      last?.pythId ??
      (
        (await this.c.readContract({
          address: this.d.contracts.allowList,
          abi: stockTokenAllowListAbi,
          functionName: "asset",
          args: [token],
        })) as { pythId: Hex }
      ).pythId;
    const upd = await this.d.prices.latest({
      token,
      pythId,
      refPrice8: last?.refPrice8 ?? 0n,
      now: s.now,
    });
    if (!upd) throw new NoPrice();
    return { ...call, args: [token, dayId, upd], value: await this.fee(upd) };
  }

  /** Mock mode only (spec adjustment 2): give the MockAggregator a fresh round at the bell, with the same price. */
  private async ensureMockRound(d: DaySnap, price8: bigint): Promise<void> {
    const r = await findRound(this.d.clients.client, d.clFeed, d.closeTs);
    if (r && d.closeTs - r.updatedAt <= CL_FRESH) return;
    const latest = await latestRound(this.d.clients.client, d.clFeed);
    // A round already after the bell: a new one stamped closeTs - 30 would go back in time, so post nothing.
    if (latest && latest.updatedAt > d.closeTs) return;
    const phase = latest ? latest.roundId >> 64n : 1n;
    const n = latest ? (latest.roundId & ((1n << 64n) - 1n)) + 1n : 1n;
    const receipt = await this.send(
      {
        address: d.clFeed,
        abi: mockAggregatorAbi,
        functionName: "setRound",
        args: [(phase << 64n) | n, price8, BigInt(d.closeTs - 30)],
      },
      null,
    );
    if (receipt.status !== "success")
      throw new Error(`mock setRound reverted on ${d.clFeed} (tx ${receipt.hash})`);
  }

  /** After a reverted receipt, simulates once more: the benign error name if the call now reverts with one. */
  private async benignNow(call: Call): Promise<string | undefined> {
    try {
      await this.simulate(call);
      return undefined;
    } catch (e) {
      const name = revertName(e);
      return name !== undefined && BENIGN.has(name) ? name : undefined;
    }
  }

  private simulate(call: Call) {
    return this.c.simulateContract({
      ...call,
      abi: withErrors(call.abi),
      account: this.d.clients.account,
    });
  }

  private async send(call: Call, a: Action | null): Promise<Receipt> {
    const { request } = await this.simulate(call);
    const gas = await this.c.estimateContractGas({
      ...call,
      abi: withErrors(call.abi),
      account: this.d.clients.account,
    });
    const fees: Record<string, bigint> = {};
    if (this.d.cfg.maxFeeGwei !== undefined) {
      const cap = this.d.cfg.maxFeeGwei * 1_000_000_000n;
      const est = await this.c.estimateFeesPerGas();
      const max = est.maxFeePerGas < cap ? est.maxFeePerGas : cap;
      fees.maxFeePerGas = max;
      fees.maxPriorityFeePerGas = est.maxPriorityFeePerGas < max ? est.maxPriorityFeePerGas : max;
    }
    const hash = await this.w.writeContract({ ...request, gas: (gas * 12n) / 10n, ...fees });
    const timer = setTimeout(
      () =>
        this.d.alerts.raise("txPending", "keeper transaction pending for over 60 s", {
          hash,
          action: a?.kind,
        }),
      60_000,
    );
    try {
      const receipt = await this.c.waitForTransactionReceipt({
        hash,
        timeout: this.d.cfg.txTimeoutSeconds * 1_000,
      });
      return { ...receipt, hash };
    } finally {
      clearTimeout(timer);
    }
  }
}
