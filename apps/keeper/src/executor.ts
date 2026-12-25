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
} from "./abis.ts";
import { findCloseRound, latestRound } from "./chainlink.ts";
import type { KeeperConfig } from "./config.ts";
import { BENIGN, classify, isForeignRevert, revertName, STALE_HINT } from "./errors.ts";
import type { MockIo, MockRounds } from "./mock-rounds.ts";
import type { Action } from "./planner.ts";
import type { DaySnap, Snapshot } from "./snapshot.ts";
import { dayTag } from "./stuck.ts";
import { type Call, FeeCapError, type Receipt, ReserveError, TxInFlight, TxSender } from "./tx.ts";

/** `pending`: sent, but without a receipt yet; its result follows from resume() in a later tick. */
export type ExecStatus = "sent" | "skipped" | "retry" | "alert" | "reverted" | "pending";
export type ExecResult = {
  /** Not sent, because the wallet keeps the rest for settling. */
  reserve?: boolean;
  action: Action;
  status: ExecStatus;
  hash?: Hex;
  gasUsed?: bigint;
  error?: string;
  errorName?: string;
  /** Deferral events in the receipt (a payout USDC refused again). */
  deferred?: number;
  /** claimMany only: the accounts of the market's ClaimDeferred events (backed off per account). */
  deferredAccounts?: Address[];
  /** processQueue only: the WithdrawProcessed events in the receipt (0: the queue did not move). */
  processed?: number;
  /** processQueue and claimMany: how many requests or accounts the batch had. */
  asked?: number;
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

/** processQueue and claimMany: no batch may need more gas than a quarter of the block's limit, nor than this. On Base one
 *  transaction may use 16,777,216 whatever the block's limit says (EIP-7825), and other chains have limits of their own. */
export const BATCH_GAS_MAX = 8_000_000n;

type Loose = {
  readContract(p: Record<string, unknown>): Promise<unknown>;
  getBlock(): Promise<{ gasLimit: bigint }>;
};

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
  private readonly tx: TxSender;

  constructor(private readonly d: ExecutorDeps) {
    this.c = d.clients.client as unknown as Loose;
    this.tx = new TxSender(d);
  }

  /** A transaction is out without a receipt: run() sends nothing until resume() has seen its nonce used. */
  get busy(): boolean {
    return this.tx.busy;
  }

  /** Before a tick's actions: follows up the transaction in flight. The result of its action once it is mined. */
  async resume(deadline: number): Promise<ExecResult | null> {
    const landed = await this.tx.resume(deadline);
    if (!landed) return null;
    const { action, call, receipt } = landed;
    try {
      return await this.outcome(action, call, receipt);
    } catch (e) {
      if (!(e instanceof StaleReceipt)) throw e;
      // The next plan searches for the round again.
      const { hash, gasUsed } = receipt;
      return { action, status: "skipped", hash, gasUsed, error: e.message, errorName: e.errorName };
    }
  }

  /** Runs one action. No receipt is waited for past `deadline` (Date.now() milliseconds); a transaction that is still
   *  out then is `pending`. `keep`: a payment that could leave less than this in the wallet is not sent (`reserve`). */
  async run(
    a: Action,
    s: Snapshot,
    deadline = Number.POSITIVE_INFINITY,
    keep?: bigint,
  ): Promise<ExecResult> {
    if (this.busy) return { action: a, status: "pending" };
    const tries = a.kind === "settleClose" ? HINT_TRIES : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        const { call, asked } = await this.build(a, s, deadline, keep);
        const receipt = await this.tx.send(call, a, deadline, keep);
        // Only a transaction that went out shows that the wallet can pay; its balance alone does not.
        this.d.alerts.resolve("balance", "empty");
        const r = await this.outcome(a, call, receipt);
        return asked === undefined ? r : { ...r, asked };
      } catch (e) {
        if (e instanceof TxInFlight) return { action: a, status: "pending", hash: e.hash };
        if (e instanceof ReserveError)
          return { action: a, status: "skipped", reserve: true, error: e.message };
        const name = e instanceof StaleReceipt ? e.errorName : revertName(e);
        if (
          attempt < tries &&
          name !== undefined &&
          STALE_HINT.has(name) &&
          Date.now() < deadline
        ) {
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
        return this.failed(a, e, s);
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

  /** What a mined transaction did. Throws StaleReceipt for a settleClose whose hint went stale before it was mined. */
  private async outcome(a: Action, call: Call, receipt: Receipt): Promise<ExecResult> {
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

  private failed(a: Action, e: unknown, s: Snapshot): ExecResult {
    if (e instanceof NoRound)
      return {
        action: a,
        status: "skipped",
        noRound: true,
        error: "no Chainlink round at or before the bell",
      };
    if (e instanceof StaleReceipt)
      return { ...this.reverted(a, e.receipt), errorName: e.errorName };
    // TxSender has raised txFeeCap.
    if (e instanceof FeeCapError)
      return { action: a, status: "retry", error: e.message, errorName: e.name };
    const k = classify(e);
    if (k.cls === "alert") {
      // The name without the text of `Error(<text>)`: with the text, every new one would open a new alert.
      const name = /^\w+/.exec(k.name ?? "")?.[0] ?? "unknown";
      // An empty wallet is one problem, whatever could not be sent for it.
      if (name === "InsufficientFunds")
        this.d.alerts.raise("balance", "empty", "the keeper cannot pay for its transactions", {
          action: a.kind,
        });
      else
        this.d.alerts.raise("action", `${a.kind}:${name}${dayTag(a, s)}`, "keeper action failed", {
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

  private async build(
    a: Action,
    s: Snapshot,
    deadline: number,
    keep?: bigint,
  ): Promise<{ call: Call; asked?: number }> {
    if (a.kind === "processQueue")
      return this.batch(
        (n) => ({
          address: this.d.contracts.pool,
          abi: housePoolAbi,
          functionName: "processQueue",
          args: [BigInt(n)],
        }),
        a.maxItems,
        keep,
      );
    if (a.kind === "claimMany")
      return this.batch(
        (n) => ({
          address: a.market,
          abi: iLMSRMarketAbi,
          functionName: "claimMany",
          args: [a.accounts.slice(0, n)],
        }),
        a.accounts.length,
        keep,
      );
    return { call: await this.callFor(a, s, deadline) };
  }

  /** As many requests, or claims, as fit the gas of one batch, at most `most`. One takes about 60,000 to 100,000 gas, so the
   *  estimate decides. With `keep`, also no more than the wallet can pay for with that much left in it: anybody can make many of
   *  them, and settling must not wait for gas money because of it. processQueue stops by itself at a request that is not matured or that the pool cannot pay. */
  private async batch(
    batch: (n: number) => Call,
    most: number,
    keep?: bigint,
  ): Promise<{ call: Call; asked: number }> {
    const quarter = (await this.c.getBlock()).gasLimit / 4n;
    let room = quarter < BATCH_GAS_MAX ? quarter : BATCH_GAS_MAX;
    if (keep !== undefined) {
      const paid = await this.tx.gasAbove(keep);
      if (paid < room) room = paid;
      if (room === 0n) throw new ReserveError();
    }
    let n = most;
    for (let gas = 0n; n > 1; ) {
      gas = await this.tx.gasFor(batch(n));
      if (gas <= room) break;
      n = Math.max(1, Math.min(n - 1, Number((BigInt(n) * room) / gas)));
    }
    return { call: batch(n), asked: n };
  }

  private async callFor(
    a: Exclude<Action, { kind: "processQueue" | "claimMany" }>,
    s: Snapshot,
    deadline: number,
  ): Promise<Call> {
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
          await this.d.rounds.ensureClose(this.mockIo(deadline), d.clFeed, {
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
      case "listDay": {
        if (this.d.rounds)
          await this.d.rounds.ensureFresh(this.mockIo(deadline), await this.feedOf(a.token), s.now);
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
    }
  }

  /** Mock mode only: rounds are written with the keeper's own key through MockProxy.setRound. */
  private mockIo(deadline: number): MockIo {
    return {
      reader: this.d.clients.client,
      write: async (feed, w) => {
        const receipt = await this.tx.send(
          {
            address: feed,
            abi: mockProxyAbi,
            functionName: "setRound",
            args: [w.roundId, w.answer, BigInt(w.updatedAt)],
          },
          null,
          deadline,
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
      await this.tx.simulate(call);
      return undefined;
    } catch (e) {
      return revertName(e) ?? "";
    }
  }
}
