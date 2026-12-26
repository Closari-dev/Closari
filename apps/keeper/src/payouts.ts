// What the keeper pays out for others: traders' claims and withdrawals that USDC refused. Anybody can make thousands of
// tiny positions, so these are looked at only after the day is settled, swept and the next one listed, a limited number
// in each tick, and the next tick goes on where this one stopped.
import { type Contracts, type Logger, limiter, safeErrorText } from "@closari/service";
import type { Address, PublicClient } from "viem";
import { housePoolAbi, iLMSRMarketAbi } from "./abis.ts";
import type { KeeperConfig } from "./config.ts";
import type { Discovery } from "./discovery.ts";
import { actionKey, claimKey } from "./planner.ts";
import type { MarketSnap, Snapshot } from "./snapshot.ts";
import { State, utcDay } from "./time.ts";

/** Accounts and receivers asked about in one tick. */
export const READS_PER_TICK = 1_000;

export type MarketClaims = { market: Address; accounts: Address[] };
export type PayoutsDue = { claims: MarketClaims[]; receivers: Address[] };

type Item = { market: Address; account: Address } | { receiver: Address };

export type PayoutDeps = {
  client: PublicClient;
  contracts: Contracts;
  discovery: Discovery;
  cfg: Pick<KeeperConfig, "claimTraders" | "claimMin" | "claimMaxAgeDays" | "rpcBatchSize">;
  log: Logger;
};

export class Payouts {
  /** Per final market, the accounts that have nothing to claim, or less than CLAIM_MIN: that stays so. */
  readonly paid = new Map<Address, Set<Address>>();
  private next = 0;

  constructor(private readonly d: PayoutDeps) {}

  /** Every known trader of a final market has been seen with nothing left that the keeper would pay. */
  settled(m: MarketSnap): boolean {
    return !this.d.cfg.claimTraders || this.open(m.address).length === 0;
  }

  markPaid(market: Address, accounts: Iterable<Address>): void {
    const paid = this.paid.get(market) ?? new Set();
    for (const a of accounts) paid.add(a);
    this.paid.set(market, paid);
  }

  /** Asks the next accounts, at most READS_PER_TICK and until `deadline`, what they can claim. `waits`: the keys that
   *  are backed off. A read that fails leaves its account for a later tick and holds up no other. */
  async read(s: Snapshot, waits: (key: string) => boolean, deadline: number): Promise<PayoutsDue> {
    const items = this.items(s, waits);
    const from = items.length ? this.next % items.length : 0;
    const turn = [...items.slice(from), ...items.slice(0, from)].slice(0, READS_PER_TICK);
    const claims = new Map<Address, Address[]>();
    const receivers: Address[] = [];
    const errors: unknown[] = [];
    const small = new Map<Address, { accounts: Address[]; amount: bigint }>();
    const { rpcBatchSize } = this.d.cfg;
    const gate = limiter(rpcBatchSize);
    let done = 0;
    while (done < turn.length && Date.now() < deadline) {
      const batch = turn.slice(done, done + rpcBatchSize);
      await Promise.all(
        batch.map(async (item) => {
          try {
            const amount = await gate(() => this.amount(item, s.blockNumber));
            if ("receiver" in item) {
              // Paid: a later deferral emits WithdrawDeferred again.
              if (amount === 0n) this.d.discovery.deferredReceivers.delete(item.receiver);
              else receivers.push(item.receiver);
            } else if (amount === 0n) this.markPaid(item.market, [item.account]);
            else if (amount < this.d.cfg.claimMin) {
              // Anybody can make thousands of tiny positions, and paying one costs the keeper more than it is worth.
              this.markPaid(item.market, [item.account]);
              const seen = small.get(item.market) ?? { accounts: [], amount: 0n };
              small.set(item.market, {
                accounts: [...seen.accounts, item.account],
                amount: seen.amount + amount,
              });
            } else claims.set(item.market, [...(claims.get(item.market) ?? []), item.account]);
          } catch (e) {
            errors.push(e);
          }
        }),
      );
      done += batch.length;
    }
    this.next = from + done;
    // Once: from now on they count as done here. Twenty names are enough to look one up.
    for (const [market, { accounts, amount }] of small)
      this.d.log("info", "claims below CLAIM_MIN are left to their traders", {
        market,
        claims: accounts.length,
        amount,
        accounts: accounts.slice(0, 20),
      });
    if (errors.length)
      this.d.log("warn", "payouts not read; they wait for a later tick", {
        reads: errors.length,
        error: safeErrorText(errors[0]),
      });
    return {
      claims: [...claims].map(([market, accounts]) => ({ market, accounts })),
      receivers,
    };
  }

  /** Forgets the markets that `keep` does not name. */
  forget(keep: (market: Address) => boolean): void {
    for (const m of this.paid.keys()) if (!keep(m)) this.paid.delete(m);
  }

  private open(market: Address): Address[] {
    const { traders, deferredClaims } = this.d.discovery;
    const paid = this.paid.get(market);
    const all = new Set([...(traders.get(market) ?? []), ...(deferredClaims.get(market) ?? [])]);
    return paid ? [...all].filter((a) => !paid.has(a)) : [...all];
  }

  private items(s: Snapshot, waits: (key: string) => boolean): Item[] {
    const { discovery, cfg } = this.d;
    const out: Item[] = [...discovery.deferredReceivers]
      .filter((receiver) => !waits(actionKey({ kind: "claimWithdrawal", receiver, due: 0 })))
      .map((receiver) => ({ receiver }));
    if (!cfg.claimTraders) return out;
    const known = s.days.flatMap((d) => d.markets);
    const final = known.filter((m) => m.state !== State.Trading).map((m) => m.address);
    const recent = new Set(known.map((m) => m.address));
    // Older days: only the claims that were refused before, up to CLAIM_MAX_AGE_DAYS.
    const oldest = utcDay(s.now) - cfg.claimMaxAgeDays;
    const older = [...discovery.deferredClaims.keys()].filter(
      (m) => !recent.has(m) && (discovery.markets.get(m)?.dayId ?? -1) >= oldest,
    );
    for (const market of [...final, ...older])
      for (const account of this.open(market))
        if (!waits(claimKey(market, account))) out.push({ market, account });
    return out;
  }

  /** At the snapshot's block, where the market is final: a node behind it would answer 0 for a claim to come. */
  private amount(item: Item, blockNumber: bigint): Promise<bigint> {
    const { client, contracts } = this.d;
    return "receiver" in item
      ? client.readContract({
          address: contracts.pool,
          abi: housePoolAbi,
          functionName: "owedWithdrawal",
          args: [item.receiver],
          blockNumber,
        })
      : client.readContract({
          address: item.market,
          abi: iLMSRMarketAbi,
          functionName: "claimable",
          args: [item.account],
          blockNumber,
        });
  }
}
