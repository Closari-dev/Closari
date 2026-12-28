import { iLMSRMarketAbi, lMSRMarketAbi } from "@closari/core";
import { fromTs, jsonb, numeric, type Sql, toAddress, toHex, tsParam } from "@closari/db";
import { isInsufficientFunds, isKnown, safeErrorText, withErrors } from "@closari/service";
import {
  type Abi,
  type Address,
  type Hex,
  isAddressEqual,
  type PublicClient,
  parseSignature,
  recoverTypedDataAddress,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import type { ApiDeps } from "../deps.ts";
import { ApiError } from "../errors.ts";
import { ownClientOf, type ReadCall, readsOf } from "../reads.ts";
import {
  eip3009TypedData,
  type Intent,
  type IntentJson,
  intentFromJson,
  intentHash,
  intentJson,
  permit2TypedData,
} from "./intent.ts";
import {
  assertChainOnTime,
  assertNotHalted,
  type MarketMeta,
  marketMeta,
  tradingTime,
} from "./quote.ts";
import { accountsReverting, pauseRelay, relayPaused, revertsInARow } from "./relay-state.ts";
import { maybeBroadcast, nodeSawIt, revertOf } from "./revert.ts";
import { type Call, FeeCapError, GasCeilingError, type Prepared, type TxSender } from "./sender.ts";
import {
  callsIntent,
  isIntentExecution,
  nonceUsed,
  SUPERSEDE_CLOCK_SKEW_SECONDS,
  SUPERSEDE_LOOKBACK_BLOCKS,
  TRADE_EVENT,
} from "./supersede.ts";
import { type UsdgService, usdgAbi } from "./usdg.ts";

/** An account whose last relays of the UTC day all reverted, this many, gets no more of them that day. */
export const ACCOUNT_REVERTS = 5;
/** The operator hears of it when this many relays in a row reverted, of at least REVERTING_ACCOUNTS accounts: then it is
 *  hardly the accounts' doing. Relaying goes on: what reverts can cost is bounded by the daily gas budget. */
export const REVERTS_ALERT = 5;
export const REVERTING_ACCOUNTS = 3;
/** anvil's chain id: the local devnet and the public test network. */
const ANVIL_CHAIN_ID = 31_337;
/** So many relays may wait for their turn: a relay takes about a second, and the proxy gives up after 30. */
export const LINE_MAX = 20;
/** Receipt sweep period, and the age after which a `sent` row the chain does not know is marked dropped. */
export const SWEEP_EVERY_MS = 60_000;
export const STALE_SENT_SECONDS = 900;
export type RelayInput =
  | { intentId: Hex; signature: Hex }
  | { intent: IntentJson; mode: "eip3009" | "permit2"; signature: Hex };
export type RelayOutcome = "mined" | "reverted" | "superseded";
type SentRow = {
  id: number;
  account: Address;
  market: Address;
  mode: string;
  intentId: Hex;
  createdAt: number;
};
/** What the search for an execution needs of a Trade event. */
type TradeFound = {
  transactionHash: Hex | null;
  blockNumber: bigint | null;
  args: { shares?: bigint; isBuy?: boolean };
};
type Receipt = {
  status: "success" | "reverted";
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  blockNumber: bigint;
  /** Base charges for the data on its parent chain apart from the gas. */
  l1Fee?: unknown;
};
/** The whole price of a transaction, in wei. */
const paidFor = (r: Receipt): bigint =>
  r.gasUsed * r.effectiveGasPrice +
  (typeof r.l1Fee === "bigint" || typeof r.l1Fee === "string" ? BigInt(r.l1Fee) : 0n);
const QUOTE_ABI = withErrors(iLMSRMarketAbi as Abi) as typeof iLMSRMarketAbi;
const b = (h: string) => Buffer.from(h.slice(2), "hex");
/** The relays that count as used (spec P21), the one definition behind the caps, `/v1/status` and
 *  `/v1/accounts` `relaysToday`. A `sent` row holds its reservation (gas limit × max fee) in fee_wei until its
 *  receipt replaces it with the fee paid, so the gas cap never undercounts. */
export const RELAY_COUNTED: readonly string[] = ["sent", "mined", "reverted", "superseded"];
/** Statuses that block another relay of the same intent. A `dropped` row was never broadcast (or never reached the
 *  chain), so the intent may be sent again over it. A `reverted` row blocks too: relays.intent_id is unique, and
 *  reusing a reverted row would drop its spent gas and its trade from the caps. */
const BLOCKING = ["sent", "mined", "reverted", "superseded"];

/** A relay needs this long between its check and its block. One that is mined after its deadline or the halt reverts
 *  at the relayer's cost, and reverts in a row end the day's relays for the account. */
const RELAY_LEAD_SECONDS = 5;
/** The halt goes before the deadline, which always ends before it: "expired" would send the owner to build again. */
function assertInTime(m: MarketMeta, t: Intent, now: number): void {
  assertNotHalted(m, now + RELAY_LEAD_SECONDS + 1);
  if (BigInt(now + RELAY_LEAD_SECONDS) > t.deadline) throw new ApiError("INTENT_EXPIRED");
}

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
  /** Serialises everything from the duplicate and cap checks to the broadcast, so concurrent requests cannot pass a
   *  cap, a pause cannot be missed, and the relayer's nonces stay in order. */
  private gate: Promise<unknown> = Promise.resolve();
  private inLine = 0;
  /** The relays of each connection (rateIdOf) in the UTC day `day`. In memory only: an address is never stored, and what a
   *  restart forgets, the caps in the database still bound. */
  private connections = { day: "", used: new Map<string, number>() };

  constructor(
    private readonly deps: ApiDeps,
    readonly sender: TxSender,
  ) {}

  /** For what the relayer itself asks: it does not wait behind the visitors. */
  private get own(): PublicClient | undefined {
    return this.deps.client && ownClientOf(this.deps.client);
  }

  private get usdg(): UsdgService | undefined {
    return this.deps.services.usdg as UsdgService | undefined;
  }

  /** The env switch (RELAY_ENABLED) and the database flag (relay.paused, set by relay:pause or a low balance). */
  async enabled(): Promise<boolean> {
    return this.deps.cfg.relayEnabled && !(await relayPaused(this.deps.sql));
  }

  pause(reason: string, detail: Record<string, unknown> = {}): Promise<void> {
    return pauseRelay(this.deps.sql, this.deps.alerts, reason, detail);
  }

  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    // Whoever is too far back would be cut off by the proxy before the turn comes, and may then not know what became of the order.
    if (this.inLine >= LINE_MAX) return Promise.reject(new ApiError("RATE_LIMITED"));
    this.inLine += 1;
    const p = this.gate.then(f, f).finally(() => {
      this.inLine -= 1;
    });
    this.gate = p.catch(() => {});
    return p;
  }

  /** Spec §8.4 relay steps 1 and 3–8 (step 2, the geofence, is in the procedure). Buys only (D39). */
  async relay(input: RelayInput, connection: string): Promise<{ relayId: number; txHash: Hex }> {
    const deps = this.deps;
    const client = deps.client;
    // The relayer's call is always simulated first; without a chain client nothing is sent.
    if (!client) throw new ApiError("UPSTREAM_RPC");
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
    // On anvil's chain everyone can sign for its ten public accounts: their USDC is not a stranger's to trade with.
    if (deps.chainId === ANVIL_CHAIN_ID && !deps.cfg.relayPublicTestAccounts && isKnown(t.owner))
      throw new ApiError("BAD_REQUEST", {
        field: "owner",
        issue: "everyone knows the key of this test account; use one of your own",
      });
    // Only a market the indexer knows: the relayer never pays gas for a call into an arbitrary contract.
    const meta = await marketMeta(sql, t.market);
    const head = await deps.chain.head();
    assertChainOnTime(deps, head);
    assertInTime(meta, t, tradingTime(deps, head));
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
    // A contract wallet or an EIP-7702 delegated account can make its own call revert or burn gas at the relayer's
    // cost (a fallback, a hook on the token pull): such owners send their trades directly.
    await this.refuseCode(client, t.owner);
    await this.refuseSmall(client, t, head.number);
    await this.refuseUnfunded(client, t, head.number);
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
    // A raw intent is stored only once every check has passed, inside the lock (see gateAndSend); it is kept until
    // its deadline, or the market's halt if that is sooner (after which it cannot trade), plus the purge grace.
    const store =
      "intentId" in input ? null : { expiresAt: Math.min(Number(t.deadline), meta.haltTs) };
    return this.exclusive(() => this.gateAndSend(meta, t, id, mode, call, store, connection));
  }

  /** RELAY_OWNER_CONTRACT when the owner holds code (a contract wallet or an EIP-7702 delegation). */
  private async refuseCode(client: PublicClient, owner: Address): Promise<void> {
    const code = await client.getCode({ address: owner });
    if (code && code !== "0x") throw new ApiError("RELAY_OWNER_CONTRACT");
  }

  /** An order that its owner cannot pay does not wait in line with those that can be carried out. */
  private async refuseUnfunded(client: PublicClient, t: Intent, block: bigint): Promise<void> {
    const { usdg } = this.deps.contracts;
    const call = { address: usdg, abi: usdgAbi, functionName: "balanceOf", args: [t.owner] };
    const has = await readsOf(client).read<bigint>(call, block);
    if (has < t.maxTotal)
      throw new ApiError("SIMULATION_REVERTED", { error: "InsufficientBalance" });
  }

  /** Every relay uses one of the day's, whatever its size: orders of next to nothing could use them all up. */
  private async refuseSmall(client: PublicClient, t: Intent, block: bigint): Promise<void> {
    const least = this.deps.cfg.relayMinGross;
    if (least === 0n) return;
    let gross: bigint;
    try {
      [gross] = await readsOf(client).read<readonly [bigint, bigint]>(
        {
          address: t.market,
          abi: QUOTE_ABI,
          functionName: "quoteBuy",
          args: [t.outcome, t.shares, t.owner],
        },
        block,
      );
    } catch (e) {
      throw await this.prepareError(e);
    }
    if (gross < least)
      throw new ApiError("RELAY_ORDER_TOO_SMALL", {
        gross: gross.toString(),
        minGross: least.toString(),
      });
  }

  private usedBy(connection: string, day: string): number {
    if (this.connections.day !== day) this.connections = { day, used: new Map() };
    return this.connections.used.get(connection) ?? 0;
  }

  private async gateAndSend(
    meta: MarketMeta,
    t: Intent,
    id: Hex,
    mode: "eip3009" | "permit2",
    call: Call,
    store: { expiresAt: number } | null,
    connection: string,
  ): Promise<{ relayId: number; txHash: Hex }> {
    const deps = this.deps;
    const sql = deps.sql;
    // A pause can land while this request waited for the gate.
    if (!(await this.enabled())) throw new ApiError("RELAY_DISABLED");
    const [dup] = await sql<{ id: number; status: string }[]>`
      select id, status from relays where intent_id = ${b(id)}`;
    if (dup && BLOCKING.includes(dup.status))
      throw new ApiError("RELAY_DUPLICATE", { relayId: Number(dup.id) });
    const day = new Date(deps.now() * 1_000).toISOString().slice(0, 10);
    const [mine] = await sql<{ n: number }[]>`
      select count(*)::int as n from relays
      where account = ${b(t.owner)} and utc_day = ${day} and status in ${sql(RELAY_COUNTED)}`;
    if ((mine?.n ?? 0) >= deps.cfg.relayPerAccountDay)
      throw new ApiError("RELAY_ACCOUNT_CAP", { perDay: deps.cfg.relayPerAccountDay });
    if ((await revertsInARow(sql, b(t.owner), day, ACCOUNT_REVERTS)) >= ACCOUNT_REVERTS)
      throw new ApiError("RELAY_ACCOUNT_CAP", { revertsInARow: ACCOUNT_REVERTS });
    const perConnection = deps.cfg.relayPerConnectionDay;
    if (this.usedBy(connection, day) >= perConnection)
      throw new ApiError("RELAY_CONNECTION_CAP", { perDay: perConnection });
    const [all] = await sql<{ n: number; gas: string }[]>`
      select count(*)::int as n, coalesce(sum(fee_wei), 0)::text as gas from relays
      where utc_day = ${day} and status in ${sql(RELAY_COUNTED)}`;
    const spent = BigInt(all?.gas ?? "0");
    if ((all?.n ?? 0) >= deps.cfg.relayDailyMax || spent >= deps.cfg.relayDailyGasWei)
      throw new ApiError("RELAY_GLOBAL_CAP");
    if (
      deps.cfg.relayMinBalanceWei !== undefined &&
      (await this.sender.balance()) < deps.cfg.relayMinBalanceWei
    ) {
      await this.pause("lowBalance", { relayer: this.sender.address });
      throw new ApiError("RELAY_DISABLED");
    }
    // Again under the lock, just before signing: the owner may have delegated code since the first check.
    if (this.own) await this.refuseCode(this.own, t.owner);
    // And the time again: others may have been sent while this one waited for its turn.
    const now = await deps.chain.head();
    assertChainOnTime(deps, now);
    assertInTime(meta, t, tradingTime(deps, now));
    let p: Prepared;
    try {
      p = await this.sender.prepare(call);
    } catch (e) {
      throw await this.prepareError(e);
    }
    await deps.alerts.clear("relayFeeCap");
    // The worst case of this transaction must fit too.
    if (spent + p.reserveWei > deps.cfg.relayDailyGasWei) throw new ApiError("RELAY_GLOBAL_CAP");
    if (store)
      await sql`insert into trade_intents (intent_id, owner, market, mode, intent, typed_data, expires_at)
        values (${b(id)}, ${b(t.owner)}, ${b(t.market)}, ${mode}, ${jsonb(sql, intentJson(t))}, null,
                ${tsParam(sql, store.expiresAt)})
        on conflict (intent_id) do nothing`;
    // A dropped row of the same intent is reused for the resend (it held nothing against the caps).
    const [row] = await sql<{ id: number }[]>`
      insert into relays (intent_id, account, market, mode, utc_day, status, tx, fee_wei)
      values (${b(id)}, ${b(t.owner)}, ${b(t.market)}, ${mode}, ${day}, 'sent', ${b(p.hash)},
              ${numeric(sql, p.reserveWei)})
      on conflict (intent_id) do update set
        account = excluded.account, market = excluded.market, mode = excluded.mode, utc_day = excluded.utc_day,
        status = 'sent', tx = excluded.tx, fee_wei = excluded.fee_wei, gas_used = null, error_code = null,
        created_at = now()
      where relays.status = 'dropped'
      returning id`;
    if (!row) throw new ApiError("RELAY_DUPLICATE");
    const relayId = Number(row.id);
    const count = () => this.connections.used.set(connection, this.usedBy(connection, day) + 1);
    try {
      await this.sender.broadcast(p);
      count();
    } catch (e) {
      if (maybeBroadcast(e) && (!nodeSawIt(e) || (await this.known(p.hash)))) {
        count();
        // It may be in the mempool: keep the row `sent` with its hash; the receipt sweep resolves it.
        deps.log("warn", "relay broadcast unconfirmed", { relayId, error: safeErrorText(e) });
        return { relayId, txHash: p.hash };
      }
      const funds = isInsufficientFunds(e);
      const name = revertOf(e);
      // Not broadcast (or the node does not hold this hash): the row is dropped and its reservation released.
      const code = funds
        ? "INSUFFICIENT_FUNDS"
        : nodeSawIt(e)
          ? "NONCE_TAKEN"
          : (name ?? "SEND_FAILED");
      await sql`update relays set status = 'dropped', fee_wei = null, error_code = ${code}
        where id = ${relayId}`;
      deps.log("warn", "relay send failed", { relayId, error: safeErrorText(e) });
      if (funds) {
        await this.pause("lowBalance", { relayer: this.sender.address });
        throw new ApiError("RELAY_DISABLED");
      }
      if (name) throw new ApiError("SIMULATION_REVERTED", { error: name });
      throw new ApiError("UPSTREAM_RPC");
    }
    void this.track(relayId, p.hash);
    return { relayId, txHash: p.hash };
  }

  /** The node knows this transaction hash (pending or mined). An RPC failure counts as known: the sweep decides. */
  private async known(hash: Hex): Promise<boolean> {
    return (this.own as PublicClient).getTransaction({ hash }).then(
      () => true,
      (x) => !(x instanceof TransactionNotFoundError),
    );
  }

  /** The ApiError for a failure before anything was signed or sent. */
  private async prepareError(e: unknown): Promise<unknown> {
    if (e instanceof GasCeilingError)
      return new ApiError("RELAY_GAS_LIMIT", {
        estimate: e.estimate.toString(),
        gasLimit: e.limit.toString(),
        ceiling: this.deps.cfg.relayMaxGas.toString(),
      });
    if (e instanceof FeeCapError) {
      await this.deps.alerts.raise(
        "relayFeeCap",
        "relayFeeCap",
        "MAX_FEE_GWEI is below the base fee: relays are refused until fees fall",
        { baseFeePerGas: e.baseFeePerGas.toString(), capPerGas: e.capPerGas.toString() },
      );
      return new ApiError("RELAY_FEE_CAP");
    }
    if (isInsufficientFunds(e)) {
      await this.pause("lowBalance", { relayer: this.sender.address });
      return new ApiError("RELAY_DISABLED");
    }
    const name = revertOf(e);
    if (name === "CorporateActionVisible") return new ApiError("CORPORATE_ACTION_STOP");
    if (name) return new ApiError("SIMULATION_REVERTED", { error: name });
    return e;
  }

  private async track(relayId: number, hash: Hex): Promise<void> {
    try {
      const r = await this.own?.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (r) await this.settleReceipt(relayId, r);
    } catch (e) {
      // Left `sent`: the sweep fetches the receipt later.
      this.deps.log("warn", "relay receipt not seen", { relayId, error: safeErrorText(e) });
    }
  }

  /** Mined, reverted, or superseded (reverted because this very intent was traded in another transaction). */
  async settleReceipt(relayId: number, r: Receipt): Promise<RelayOutcome | null> {
    const fee = paidFor(r);
    if (r.status === "reverted") {
      const row = await this.sentRow(relayId);
      for (const hash of row ? await this.executions(row, r.blockNumber) : []) {
        const claim = await this.claimSuperseded(relayId, hash, r.gasUsed, fee);
        if (claim === "claimed") return "superseded";
        if (claim === "gone") return null;
      }
    }
    const outcome: RelayOutcome = r.status === "success" ? "mined" : "reverted";
    return (await this.recordOutcome(relayId, outcome, r.gasUsed, fee)) ? outcome : null;
  }

  private async sentRow(relayId: number): Promise<SentRow | null> {
    const [row] = await this.deps.sql<
      {
        id: number;
        account: Buffer;
        market: Buffer;
        mode: string;
        intent_id: Buffer;
        created_at: string;
      }[]
    >`select id, account, market, mode, intent_id, created_at from relays where id = ${relayId}`;
    return row
      ? {
          id: Number(row.id),
          account: toAddress(row.account),
          market: toAddress(row.market),
          mode: row.mode,
          intentId: toHex(row.intent_id),
          createdAt: Math.floor(fromTs(row.created_at).getTime() / 1_000),
        }
      : null;
  }

  /** Transactions that traded this very intent before the relayer's reverted one, oldest first. A spent nonce is not
   *  enough (an owner can cancel or invalidate it without trading, which would hide their reverts from
   *  revertsInARow). Each candidate, within SUPERSEDE_LOOKBACK_BLOCKS up to the revert and mined no earlier than the
   *  relay row (less SUPERSEDE_CLOCK_SKEW_SECONDS), must:
   *  - be a direct call of the market's buyWithAuthorization or buyWithPermit2 whose intent hashes to this row's id
   *    (not a sibling intent with another salt, not a direct buy; a call through another contract does not count);
   *  - have succeeded, with the market's Trade for the intent and USDC's pull of exactly maxTotal to the market. */
  async executions(row: SentRow, atBlock: bigint): Promise<Hex[]> {
    const client = this.own;
    const sql = this.deps.sql;
    if (!client || (row.mode !== "eip3009" && row.mode !== "permit2")) return [];
    try {
      const read = <T>(call: ReadCall) => client.readContract(call as never) as Promise<T>;
      const spent = await nonceUsed(read, this.deps.contracts.usdg, {
        mode: row.mode,
        owner: row.account,
        intentId: row.intentId,
      });
      if (!spent) return [];
      const [ti] = await sql<{ intent: IntentJson }[]>`
        select intent from trade_intents where intent_id = ${b(row.intentId)}`;
      if (!ti) return [];
      const t = intentFromJson(ti.intent);
      if (t.owner !== row.account || t.market !== row.market) return [];
      const from = atBlock > SUPERSEDE_LOOKBACK_BLOCKS ? atBlock - SUPERSEDE_LOOKBACK_BLOCKS : 0n;
      // Base's own public RPC serves no event logs: then the indexed trades say it.
      const logs = await client
        .getLogs({
          address: t.market,
          event: TRADE_EVENT,
          args: { owner: t.owner, outcome: t.outcome, builder: t.builder },
          fromBlock: from,
          toBlock: atBlock,
        })
        .catch(() => this.indexedTrades(t, from, atBlock));
      const found: Hex[] = [];
      for (const l of logs) {
        const hash = l.transactionHash;
        if (!hash || l.blockNumber === null || l.args.shares !== t.shares || !l.args.isBuy)
          continue;
        const tx = await client.getTransaction({ hash });
        if (!tx.to || !isAddressEqual(tx.to, t.market) || !callsIntent(tx.input, row.intentId))
          continue;
        const block = await client.getBlock({ blockNumber: l.blockNumber });
        if (Number(block.timestamp) < row.createdAt - SUPERSEDE_CLOCK_SKEW_SECONDS) continue;
        const r = await client.getTransactionReceipt({ hash });
        if (r.status === "success" && isIntentExecution(t, this.deps.contracts.usdg, r.logs))
          found.push(hash);
      }
      return found;
    } catch (e) {
      this.deps.log("warn", "relay execution check failed", {
        relayId: row.id,
        error: safeErrorText(e),
      });
      return [];
    }
  }

  /** The same trades from the database, once the indexer has reached `to`: before that a trade could be missing, and nothing is
   *  concluded from it. */
  private async indexedTrades(t: Intent, from: bigint, to: bigint): Promise<TradeFound[]> {
    const { sql } = this.deps;
    for (let i = 0; ; i++) {
      const [c] = await sql<{ block: string }[]>`
        select block::text from indexer_cursor where stream = 'main'`;
      if (c && BigInt(c.block) >= to) break;
      if (i >= 30) throw new Error("the indexer has not reached the block of the relay");
      await Bun.sleep(1_000);
    }
    const rows = await sql<{ tx: Buffer; block: string; shares: string; is_buy: boolean }[]>`
      select tx, block::text, shares::text, is_buy from trades
      where market = ${b(t.market)} and owner = ${b(t.owner)} and outcome = ${t.outcome}
        and block between ${from.toString()}::bigint and ${to.toString()}::bigint
      order by block, log_index`;
    return rows.map((r) => ({
      transactionHash: toHex(r.tx),
      blockNumber: BigInt(r.block),
      args: { shares: BigInt(r.shares), isBuy: r.is_buy },
    }));
  }

  /** Marks the row superseded by `hash` unless another row already claimed that transaction. One transaction, under
   *  an advisory lock on the claim, so the tracker and the sweep (or two rows) cannot both win it. */
  private claimSuperseded(
    relayId: number,
    hash: Hex,
    gasUsed: bigint,
    feeWei: bigint,
  ): Promise<"claimed" | "taken" | "gone"> {
    const code = `SUPERSEDED_BY:${hash}`;
    return this.deps.sql.begin(async (tx) => {
      const q = tx as unknown as Sql;
      await q`select pg_advisory_xact_lock(hashtext(${code})::bigint)`;
      const [won] = await q<{ id: number }[]>`
        update relays set status = 'superseded', gas_used = ${Number(gasUsed)},
          fee_wei = ${numeric(q, feeWei)}, error_code = ${code}
        where id = ${relayId} and status = 'sent'
          and not exists (select 1 from relays where error_code = ${code})
        returning id`;
      if (won) return "claimed";
      const [now] = await q<{ status: string }[]>`select status from relays where id = ${relayId}`;
      return now?.status === "sent" ? "taken" : "gone";
    }) as Promise<"claimed" | "taken" | "gone">;
  }

  /** Records a `sent` row's outcome once (a second call for the same row changes nothing and returns false).
   *  Reverts in a row end relaying for their account for the day (gateAndSend); over several accounts they are an
   *  alert, which the next mined relay ends. */
  async recordOutcome(
    relayId: number,
    status: RelayOutcome,
    gasUsed: bigint,
    feeWei: bigint,
  ): Promise<boolean> {
    const sql = this.deps.sql;
    const [row] = await sql<{ id: number }[]>`
      update relays set status = ${status}, gas_used = ${Number(gasUsed)}, fee_wei = ${numeric(sql, feeWei)}
      where id = ${relayId} and status = 'sent' returning id`;
    if (!row) return false;
    if (status === "mined") await this.deps.alerts.clear("relayReverts");
    else if (status === "reverted") {
      const accounts = await accountsReverting(sql, REVERTS_ALERT);
      if (accounts >= REVERTING_ACCOUNTS)
        await this.deps.alerts.raise(
          "relayReverts",
          "relayReverts",
          `the last ${REVERTS_ALERT} relays reverted, of ${accounts} accounts`,
        );
    }
    return true;
  }

  /** Fetches receipts for `sent` rows (at startup and every SWEEP_EVERY_MS); a row the chain has never seen after
   *  STALE_SENT_SECONDS is marked dropped. Returns how many rows it resolved. */
  async sweep(): Promise<number> {
    const client = this.own;
    if (!client) return 0;
    const rows = await this.deps.sql<{ id: number; tx: Buffer; age: number }[]>`
      select id, tx, extract(epoch from now() - created_at)::int as age from relays
      where status = 'sent' and tx is not null order by id`;
    let n = 0;
    for (const row of rows) {
      const id = Number(row.id);
      const hash = toHex(row.tx);
      try {
        const r = await client.getTransactionReceipt({ hash });
        if (await this.settleReceipt(id, r)) n++;
      } catch (e) {
        if (!(e instanceof TransactionReceiptNotFoundError)) {
          this.deps.log("warn", "relay sweep failed", { relayId: id, error: safeErrorText(e) });
          continue;
        }
        if (row.age < STALE_SENT_SECONDS) continue;
        const known = await client.getTransaction({ hash }).then(
          () => true,
          (x) => !(x instanceof TransactionNotFoundError),
        );
        if (known) continue;
        const [d] = await this.deps.sql`update relays set status = 'dropped', fee_wei = null,
          error_code = 'NOT_MINED' where id = ${id} and status = 'sent' returning id`;
        if (d) n++;
      }
    }
    return n;
  }
}
