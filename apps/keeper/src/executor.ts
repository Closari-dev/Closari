import type { AlertSink, Clients, Contracts, Logger } from "@closari/service";
import { type Abi, type Address, type Hex, parseEventLogs } from "viem";
import {
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  mockProxyAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
  withErrors,
} from "./abis.ts";
import { findCloseRound, latestRound } from "./chainlink.ts";
import type { KeeperConfig } from "./config.ts";
import { BENIGN, classify, isForeignRevert, revertName, STALE_HINT } from "./errors.ts";
import type { MockIo, MockRounds } from "./mock-rounds.ts";
import type { Action } from "./planner.ts";
import type { DaySnap, Snapshot } from "./snapshot.ts";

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
  /** settleClose skipped: no round at or before the bell can be found (the feed wrote none, or reverts). */
  noRound?: boolean;
};

export type ExecutorDeps = {
  clients: Clients;
  contracts: Contracts;
  /** Mock mode (anvil) only: the keeper writes the local feeds' rounds. */
  rounds: MockRounds | null;
  log: Logger;
  alerts: AlertSink;
  cfg: KeeperConfig;
  /** The pause before each settleClose re-search (default HINT_RETRY_MS); tests pass 0. */
  hintRetryMs?: number;
};

/** settleClose: one search and send, then up to two more when the contract says the hint went stale (a round or a
 *  phase switch landed between the search and the call, spec §16). */
export const HINT_TRIES = 3;
/** The pause before each re-search, so the proxy (or a lagging RPC node) can settle first. */
export const HINT_RETRY_MS = 2_000;

type Call = {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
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

class NoRound extends Error {}

/** A mined settleClose reverted, and simulating it again reverts BadRound or PhaseMismatch. */
class StaleReceipt extends Error {
  constructor(
    readonly errorName: string,
    readonly receipt: Receipt,
  ) {
    super(`settleClose reverted: ${errorName}`);
  }
}

export class Executor {
  private readonly c: Loose;
  private readonly w: LooseWallet;

  constructor(private readonly d: ExecutorDeps) {
    this.c = d.clients.client as unknown as Loose;
    this.w = d.clients.wallet as unknown as LooseWallet;
  }

  async run(a: Action, s: Snapshot): Promise<ExecResult> {
    const tries = a.kind === "settleClose" ? HINT_TRIES : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.attempt(a, s);
      } catch (e) {
        const name = e instanceof StaleReceipt ? e.errorName : revertName(e);
        if (attempt < tries && name !== undefined && STALE_HINT.has(name)) {
          // The proxy moved between the search and the call: search again under the contract's rule.
          this.d.log("warn", "settleClose hint went stale; searching again", {
            action: a.kind,
            errorName: name,
            attempt,
          });
          const wait = this.d.hintRetryMs ?? HINT_RETRY_MS;
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (a.kind === "listDay" && isForeignRevert(e) && (await this.feedReverts(a.token)))
          return {
            action: a,
            status: "retry",
            error: "the asset's feed cannot be read",
            errorName: "FeedUnreadable",
          };
        return this.failed(a, e);
      }
    }
  }

  private async feedOf(token: Address): Promise<Address> {
    const asset = (await this.c.readContract({
      address: this.d.contracts.allowList,
      abi: stockTokenAllowListAbi,
      functionName: "asset",
      args: [token],
    })) as { clFeed: Address };
    return asset.clFeed;
  }

  /** The proxy itself refuses the read a listing makes (disabled, or behind an access controller). That can clear, so
   *  the listing is tried again, and the `stuck` alert tells the operator when it does not. */
  private async feedReverts(token: Address): Promise<boolean> {
    try {
      return (await latestRound(this.d.clients.client, await this.feedOf(token))) === null;
    } catch {
      return false; // the node did not answer: nothing is known about the feed
    }
  }

  private async attempt(a: Action, s: Snapshot): Promise<ExecResult> {
    const call = await this.build(a, s);
    const receipt = await this.send(call, a);
    if (receipt.status !== "success") {
      // Lost a race inside the block (the other keeper's transaction landed earlier): not an alert.
      const now = await this.revertNow(call);
      if (now !== undefined && BENIGN.has(now))
        return {
          action: a,
          status: "skipped",
          hash: receipt.hash,
          gasUsed: receipt.gasUsed,
          error: "reverted: the state moved on",
          errorName: now,
        };
      if (a.kind === "settleClose" && now !== undefined && STALE_HINT.has(now))
        throw new StaleReceipt(now, receipt);
      return this.reverted(a, receipt);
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
  }

  private reverted(a: Action, receipt: Receipt): ExecResult {
    this.d.alerts.raise("reverted", a.kind, "keeper transaction reverted", {
      action: a.kind,
      hash: receipt.hash,
    });
    return { action: a, status: "reverted", hash: receipt.hash, gasUsed: receipt.gasUsed };
  }

  private failed(a: Action, e: unknown): ExecResult {
    if (e instanceof NoRound)
      return {
        action: a,
        status: "skipped",
        noRound: true,
        error: "no Chainlink round at or before the bell",
      };
    if (e instanceof StaleReceipt)
      return { ...this.reverted(a, e.receipt), errorName: e.errorName };
    const k = classify(e);
    if (k.cls === "alert") {
      // The name without the text of `Error(<text>)`: with the text, every new one would open a new alert.
      const name = /^\w+/.exec(k.name ?? "")?.[0] ?? "unknown";
      this.d.alerts.raise("action", `${a.kind}:${name}`, "keeper action failed", {
        action: a,
        error: k.message,
        errorName: k.name,
      });
    }
    return {
      action: a,
      status: k.cls === "benign" ? "skipped" : k.cls,
      error: k.message,
      errorName: k.name,
    };
  }

  private day(s: Snapshot, token: Address, dayId: number): DaySnap {
    const d = s.days.find((x) => x.token === token && x.dayId === dayId);
    if (!d) throw new Error(`day ${token}/${dayId} not in the snapshot`);
    return d;
  }

  private async build(a: Action, s: Snapshot): Promise<Call> {
    const k = this.d.contracts;
    const oracle = (functionName: string, args: readonly unknown[]): Call => ({
      address: k.oracle,
      abi: settlementOracleAbi,
      functionName,
      args,
    });
    switch (a.kind) {
      case "settleClose": {
        const d = this.day(s, a.token, a.dayId);
        if (this.d.rounds)
          await this.d.rounds.ensureClose(this.mockIo(), d.clFeed, {
            token: d.token,
            dayId: d.dayId,
            closeTs: d.closeTs,
            refPrice8: d.refPrice8,
            openTs: d.openTs,
          });
        const roundId = await findCloseRound(this.d.clients.client, d.clFeed, d.closeTs);
        if (roundId === null) throw new NoRound();
        return oracle("settleClose", [a.token, a.dayId, roundId]);
      }
      case "voidExpired":
        return oracle("voidExpired", [a.token, a.dayId]);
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
      case "listDay": {
        if (this.d.rounds)
          await this.d.rounds.ensureFresh(this.mockIo(), await this.feedOf(a.token), s.now);
        // Non-payable, no price data (spec §8): the factory reads the proxy's latest round itself.
        return {
          address: k.factory,
          abi: marketFactoryAbi,
          functionName: "listDay",
          args: [a.token, a.dayId],
        };
      }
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

  /** Mock mode only: rounds are written with the keeper's own key through MockProxy.setRound. */
  private mockIo(): MockIo {
    return {
      reader: this.d.clients.client,
      write: async (feed, w) => {
        const receipt = await this.send(
          {
            address: feed,
            abi: mockProxyAbi,
            functionName: "setRound",
            args: [w.roundId, w.answer, BigInt(w.updatedAt)],
          },
          null,
        );
        if (receipt.status !== "success")
          throw new Error(`mock setRound reverted on ${feed} (tx ${receipt.hash})`);
      },
    };
  }

  /** After a reverted receipt, simulates once more: undefined when the call now passes, else its revert name
   *  ("" when it does not decode or the simulation fails otherwise). */
  private async revertNow(call: Call): Promise<string | undefined> {
    try {
      await this.simulate(call);
      return undefined;
    } catch (e) {
      return revertName(e) ?? "";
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
        this.d.alerts.raise("txPending", null, "keeper transaction pending for over 60 s", {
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
