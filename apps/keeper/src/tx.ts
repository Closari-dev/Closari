// The keeper's transactions, one at a time (M8 spec §7.6). Each is signed here before it is sent, so its hash and nonce
// are known whatever the node answers. While one has no receipt nothing else is sent: a second nonce would only queue
// behind it. After TX_TIMEOUT_SECONDS it is replaced at its own nonce with higher fees.
import { proof } from "@closari/core";
import {
  type AlertSink,
  type Clients,
  isUnknownHere,
  type Logger,
  safeErrorText,
  withErrors,
} from "@closari/service";
import {
  type Abi,
  type Address,
  BaseError,
  encodeFunctionData,
  type Hex,
  keccak256,
  RpcRequestError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import type { Action } from "./planner.ts";

export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };
export type Receipt = { status: string; gasUsed: bigint; logs: unknown[]; hash: Hex };
export type Fees = { max: bigint; tip: bigint };
/** A transaction of an earlier tick that is mined now. */
export type Landed = { action: Action; call: Call; receipt: Receipt };

/** A transaction is out without a receipt: nothing else may be sent until its nonce is used. */
export class TxInFlight extends Error {
  constructor(readonly hash?: Hex) {
    super("a transaction is in flight");
    this.name = "TxInFlight";
  }
}
/** What the transaction may cost would take the wallet below what is kept for settling: it is not sent. */
export class ReserveError extends Error {
  constructor() {
    super("the wallet keeps the rest for settling");
    this.name = "ReserveError";
  }
}

/** MAX_FEE_GWEI is below what the next block can ask: a transaction sent now could be stuck from the start. */
export class FeeCapError extends Error {
  constructor() {
    super("MAX_FEE_GWEI is below the base fee");
    this.name = "FeeCapError";
  }
}

/** A transaction without a receipt alerts after this long, whatever TX_TIMEOUT_SECONDS is. */
const PENDING_ALERT_MS = 60_000;
/** When the answer to a send was lost, the tick waits only this long: the next one sends the same bytes again. */
const UNCONFIRMED_WAIT_MS = 5_000;
/** An offer of this many times the market's is not raised further: what it waits for is not a higher fee. */
const ENOUGH = 4n;
const GWEI = 1_000_000_000n;

const larger = (a: bigint, b: bigint) => (a > b ? a : b);
const smaller = (a: bigint, b: bigint) => (a < b ? a : b);
/** At least 12.5% more, and at least 1 wei: nodes refuse a replacement that raises either fee by less than 10%. */
const raised = (x: bigint) => larger((x * 9n + 7n) / 8n, x + 1n);
const withMargin = (gas: bigint) => (gas * 12n) / 10n;

/** The fees of a replacement: both at least 12.5% above the old ones, or the market's when that is more. Null when the
 *  cap leaves no room for that. */
export function raiseFees(old: Fees, market: Fees, cap?: bigint): Fees | null {
  const least = raised(old.max);
  if (cap !== undefined && least > cap) return null;
  const wanted = larger(least, market.max);
  const max = cap === undefined ? wanted : smaller(wanted, cap);
  return { max, tip: smaller(larger(raised(old.tip), market.tip), max) };
}

const says = (e: unknown, re: RegExp): boolean =>
  e instanceof BaseError &&
  e.walk((x) => x instanceof BaseError && re.test(`${x.shortMessage} ${x.details}`)) !== null;
const HAS_IT = /already known|already imported|known transaction/i;
/** The chain does not have the transaction before it (any more). */
const GAP = /nonce (is )?too high/i;
const NONCE_USED = /nonce (is )?too low|nonce has already been used/i;
/** The node holds another transaction at this nonce, and these fees are too low to take its place. */
const OCCUPIED = /replacement (transaction|fee)/i;
/** The node read the request and said no. Without an answer the transaction may have arrived. */
const answered = (e: unknown): boolean =>
  e instanceof BaseError && e.walk((x) => x instanceof RpcRequestError) !== null;

type Version = { hash: Hex; raw: Hex; call: Call | null };
type Mined = { version: Version; receipt: Receipt };
type Pending = {
  nonce: number;
  /** What it was sent for; null for a mock round, or a transaction this process did not send. */
  action: Action | null;
  /** What the next version does; null: nothing but use the nonce up. */
  call: Call | null;
  /** Every version sent at this nonce, the latest last. Empty when this process did not send it. */
  versions: Version[];
  fees: Fees;
  gas: bigint;
  since: number;
  lastSent: number;
  /** A node said it has the latest version. */
  taken: boolean;
  /** A node refused a replacement for too little: one of the versions is out, though no node may show it. */
  occupied?: boolean;
};

/** viem's generics want literal ABIs; calls are built at run time, so the client is used loosely. */
type Loose = {
  simulateContract(p: Record<string, unknown>): Promise<unknown>;
  estimateContractGas(p: Record<string, unknown>): Promise<bigint>;
  estimateGas(p: Record<string, unknown>): Promise<bigint>;
  getBlock(): Promise<{ baseFeePerGas: bigint | null }>;
  estimateMaxPriorityFeePerGas(): Promise<bigint>;
  getBalance(p: { address: Address }): Promise<bigint>;
  getTransactionCount(p: { address: Address; blockTag: "latest" | "pending" }): Promise<number>;
  getTransaction(p: { hash: Hex }): Promise<unknown>;
  getTransactionReceipt(p: { hash: Hex }): Promise<Omit<Receipt, "hash">>;
  sendRawTransaction(p: { serializedTransaction: Hex }): Promise<Hex>;
};

export type TxDeps = {
  clients: Pick<Clients, "client" | "account" | "chainId">;
  log: Logger;
  alerts: AlertSink;
  cfg: { txTimeoutSeconds: number; maxFeeGwei?: bigint };
};

export class TxSender {
  private readonly c: Loose;
  private readonly timeoutMs: number;
  private readonly cap: bigint | undefined;
  private pending: Pending | null = null;
  /** The nonce after the last one seen used: a node that lags behind must not make the keeper use one twice. */
  private floor = 0;
  private lookedAtStart = false;

  constructor(private readonly d: TxDeps) {
    this.c = d.clients.client as unknown as Loose;
    this.timeoutMs = d.cfg.txTimeoutSeconds * 1_000;
    this.cap = d.cfg.maxFeeGwei === undefined ? undefined : d.cfg.maxFeeGwei * GWEI;
  }

  /** A transaction is out whose nonce is not used yet: nothing else may be sent. */
  get busy(): boolean {
    return this.pending !== null;
  }

  simulate(call: Call): Promise<unknown> {
    return this.c.simulateContract(this.request(call));
  }

  /** Simulates, prices, signs and sends a call, then waits for its receipt: at most TX_TIMEOUT_SECONDS, and not past
   *  `deadline`. `keep`: what must be left in the wallet even at the full gas limit and the most that is offered. Throws the revert, what the node refused it for, or TxInFlight when it is out without a receipt. */
  async send(call: Call, action: Action | null, deadline: number, keep?: bigint): Promise<Receipt> {
    if (this.pending) throw new TxInFlight();
    await this.simulate(call);
    const gas = await this.gasFor(call);
    const { market, next } = await this.market();
    if (this.cap !== undefined && this.cap < next) {
      this.capped("MAX_FEE_GWEI is below what the next block can ask: nothing is sent", next);
      throw new FeeCapError();
    }
    const fees = this.withinCap(market);
    if (keep !== undefined) {
      const { address } = this.d.clients.account;
      if ((await this.c.getBalance({ address })) < keep + gas * fees.max) throw new ReserveError();
    }
    const nonce = await this.freeNonce();
    const now = Date.now();
    const p: Pending = {
      nonce,
      action,
      call,
      versions: [],
      fees,
      gas,
      since: now,
      lastSent: now,
      taken: false,
    };
    const version = await this.sign(p, call);
    p.versions.push(version);
    this.pending = p;
    try {
      p.taken = (await this.broadcast(version)).taken;
    } catch (e) {
      this.pending = null;
      if (says(e, NONCE_USED)) this.floor = Math.max(this.floor, nonce + 1);
      if (says(e, GAP)) this.floor = await this.count("latest");
      // Another transaction holds the nonce, though the node did not count it: clear it like one found at start-up.
      if (says(e, OCCUPIED)) throw this.adopt(nonce, fees);
      throw e;
    }
    const mined = await this.wait(p, deadline);
    if (!mined) throw new TxInFlight(version.hash);
    return mined.receipt;
  }

  /** At the start of a tick: is the transaction in flight mined, still to be waited for, or to be replaced? Returns it
   *  once it is mined, when it did what it was sent for. Afterwards `busy` says whether anything may be sent. */
  async resume(deadline: number): Promise<Landed | null> {
    if (!this.pending && !this.lookedAtStart) {
      try {
        await this.freeNonce();
      } catch (e) {
        if (!(e instanceof TxInFlight)) throw e;
      }
      this.lookedAtStart = true;
    }
    const p = this.pending;
    if (!p) return null;
    this.noteAge(p);
    const next = await this.count("latest");
    if (next < p.nonce && Date.now() - p.since >= this.timeoutMs) {
      // For a whole timeout that is no node behind the others: the chain dropped a block with a transaction before this
      // one, which cannot be mined until its nonce is used again.
      this.d.log("warn", "the chain dropped a transaction of this keeper", {
        nonce: p.nonce,
        next,
      });
      this.pending = null;
      this.floor = next;
      return null;
    }
    if (next > p.nonce) {
      const mined = await this.receiptOf(p);
      this.done(p);
      if (!mined)
        this.d.log("warn", "the nonce in flight was used by another transaction", {
          nonce: p.nonce,
        });
      return landed(p, mined);
    }
    const last = p.versions.at(-1);
    if (Date.now() - p.lastSent >= this.timeoutMs) {
      if (!(await this.replace(p))) return null;
    } else if (last && !p.taken) {
      try {
        p.taken = (await this.broadcast(last)).taken;
      } catch (e) {
        this.d.log("warn", "a keeper transaction never arrived", {
          nonce: p.nonce,
          error: safeErrorText(e),
        });
        // No node has it and none takes it. An older version may still be out; if not, the nonce is free, and the
        // plan decides what to do with it.
        if (p.versions.length === 1) this.done(p, p.nonce);
        return null;
      }
    } else return null;
    return landed(p, await this.wait(p, deadline));
  }

  /** Sends the next version at the same nonce: the same call, or, when that would revert now (somebody else did the
   *  work), a transfer of nothing to the keeper itself. False when it could not. */
  private async replace(p: Pending): Promise<boolean> {
    let gas = 0n;
    if (p.call) {
      try {
        await this.simulate(p.call);
        gas = larger(p.gas, await this.gasFor(p.call));
      } catch (e) {
        // Anything but a revert says nothing about the call: the next tick asks again.
        if (!proof.isRevert(e)) throw e;
        p.call = null;
      }
    }
    if (!p.call) gas = withMargin(await this.c.estimateGas(this.nothing()));
    const { market } = await this.market();
    // On a chain without a public list of pending transactions (Base) a node may not know one that waits at the sequencer. Then
    // only the refusal of a replacement tells that it is out.
    const out =
      p.occupied || p.versions.length === 0 || (await this.known(...p.versions.map((v) => v.hash)));
    if (out && p.versions.length > 0 && p.fees.max >= ENOUGH * market.max) return false;
    // One that no node has any more has nothing to outbid.
    const fees = out ? raiseFees(p.fees, market, this.cap) : this.withinCap(market);
    if (!fees) {
      this.capped("MAX_FEE_GWEI leaves no room to replace a stuck transaction", raised(p.fees.max));
      return false;
    }
    const version = await this.sign({ ...p, gas, fees }, p.call);
    try {
      const sent = await this.broadcast(version);
      p.taken = sent.taken;
      // The same bytes as before, and the node has them: nothing was replaced. It is out, so the next offer is higher.
      if (sent.had && !p.occupied && p.versions.some((v) => v.hash === version.hash)) {
        p.occupied = true;
        return this.replace(p);
      }
    } catch (e) {
      // Refused for too little: the next tick offers more. Any other refusal is not cured by a higher fee.
      if (says(e, OCCUPIED)) Object.assign(p, { fees, occupied: true });
      this.d.log("error", "a stuck transaction could not be replaced", {
        nonce: p.nonce,
        maxFeePerGas: fees.max,
        error: safeErrorText(e),
      });
      return false;
    }
    Object.assign(p, { gas, fees, lastSent: Date.now(), occupied: false });
    p.versions.push(version);
    this.d.log("warn", "stuck transaction replaced", {
      nonce: p.nonce,
      hash: version.hash,
      action: p.call ? p.action?.kind : "none",
      maxFeePerGas: fees.max,
    });
    return true;
  }

  /** The nonce for a new transaction. When a transaction of this account that this process did not send holds the next
   *  one, it is adopted, and TxInFlight thrown. */
  private async freeNonce(): Promise<number> {
    const [latest, queued] = await Promise.all([this.count("latest"), this.count("pending")]);
    const nonce = Math.max(latest, this.floor);
    if (queued > nonce) throw this.adopt(nonce, (await this.market()).market);
    return nonce;
  }

  /** Takes over a nonce held by a transaction this process does not know; its fees are a guess that only rises. */
  private adopt(nonce: number, fees: Fees): TxInFlight {
    const now = Date.now();
    this.pending = {
      nonce,
      action: null,
      call: null,
      versions: [],
      fees,
      gas: 0n,
      since: now,
      lastSent: now,
      taken: true,
    };
    this.d.log("warn", "a transaction this keeper did not send holds the next nonce", { nonce });
    return new TxInFlight();
  }

  /** Whether a node took it, or its answer was lost (`taken` false). `had`: the node held these very bytes already, so they are
   *  out. Throws when it was refused and no node knows it. */
  private async broadcast(v: Version): Promise<{ taken: boolean; had: boolean }> {
    try {
      await this.c.sendRawTransaction({ serializedTransaction: v.raw });
      return { taken: true, had: false };
    } catch (e) {
      if (says(e, HAS_IT)) return { taken: true, had: true };
      // With two RPCs the refusal can be the second one's, after the primary took it.
      if (answered(e) && !(await this.known(v.hash))) throw e;
      this.d.log("warn", "a send was not confirmed by the node", {
        hash: v.hash,
        error: safeErrorText(e),
      });
      return { taken: false, had: false };
    }
  }

  /** The node knows one of the hashes. A failed read counts as known, but not the answer that this node does not know it (both
   *  RPCs were asked then): a refused send must not be waited for. Should it be out all the same, the next one has its nonce,
   *  so only one of the two can be mined. */
  private async known(...hashes: Hex[]): Promise<boolean> {
    const each = hashes.map((hash) =>
      this.c.getTransaction({ hash }).then(
        () => true,
        (e) => !(e instanceof TransactionNotFoundError || isUnknownHere(e)),
      ),
    );
    return (await Promise.all(each)).includes(true);
  }

  private async wait(p: Pending, deadline: number): Promise<Mined | null> {
    const until = p.taken ? p.lastSent + this.timeoutMs : Date.now() + UNCONFIRMED_WAIT_MS;
    const end = Math.min(until, deadline);
    for (let pause = 100; ; pause = Math.min(1_000, pause * 2)) {
      // A failed read is no receipt yet.
      const mined = await this.receiptOf(p).catch(() => null);
      if (mined) {
        this.done(p);
        return mined;
      }
      this.noteAge(p);
      const left = end - Date.now();
      if (left <= 0) return null;
      await Bun.sleep(Math.min(pause, left));
    }
  }

  /** The receipt of whichever version was mined. */
  private async receiptOf(p: Pending): Promise<Mined | null> {
    for (const version of [...p.versions].reverse()) {
      try {
        const r = await this.c.getTransactionReceipt({ hash: version.hash });
        return { version, receipt: { ...r, hash: version.hash } };
      } catch (e) {
        // Unknown to this node: another version can be the one that was mined.
        if (!(e instanceof TransactionReceiptNotFoundError || isUnknownHere(e))) throw e;
      }
    }
    return null;
  }

  private done(p: Pending, next = p.nonce + 1): void {
    this.pending = null;
    this.floor = Math.max(this.floor, next);
    this.d.alerts.resolve("txPending", null, { nonce: p.nonce });
    this.d.alerts.resolve("txFeeCap", null);
  }

  private noteAge(p: Pending): void {
    if (Date.now() - p.since < PENDING_ALERT_MS) return;
    this.d.alerts.raise("txPending", null, "keeper transaction pending for over 60 s", {
      nonce: p.nonce,
      hash: p.versions.at(-1)?.hash,
      action: p.action?.kind,
      versions: p.versions.length,
    });
  }

  private withinCap({ max, tip }: Fees): Fees {
    return this.cap === undefined
      ? { max, tip }
      : { max: smaller(max, this.cap), tip: smaller(tip, this.cap) };
  }

  private capped(msg: string, needed: bigint): void {
    this.d.alerts.raise("txFeeCap", null, msg, { cap: this.cap, needed });
  }

  /** What a new transaction offers: twice the base fee, so that a rising one does not leave it behind (the chain takes
   *  only the block's own base fee). `next` is the most the next block can ask. */
  private async market(): Promise<{ market: Fees; next: bigint }> {
    const [block, tip] = await Promise.all([
      this.c.getBlock(),
      this.c.estimateMaxPriorityFeePerGas(),
    ]);
    const base = block.baseFeePerGas ?? 0n;
    return { market: { max: base * 2n + tip, tip }, next: raised(base) };
  }

  /** The largest gas limit that can be sent now with `keep` still in the wallet, whatever the transaction uses of it. */
  async gasAbove(keep: bigint): Promise<bigint> {
    const { address } = this.d.clients.account;
    const [balance, { market }] = await Promise.all([
      this.c.getBalance({ address }),
      this.market(),
    ]);
    const { max } = this.withinCap(market);
    return balance <= keep ? 0n : max === 0n ? 2n ** 63n : (balance - keep) / max;
  }

  /** The gas limit the call would be sent with. */
  async gasFor(call: Call): Promise<bigint> {
    return withMargin(await this.c.estimateContractGas(this.request(call)));
  }

  private request(call: Call): Record<string, unknown> {
    return { ...call, abi: withErrors(call.abi), account: this.d.clients.account };
  }

  private nothing() {
    const { account } = this.d.clients;
    return { account, to: account.address, value: 0n };
  }

  private count(blockTag: "latest" | "pending"): Promise<number> {
    return this.c.getTransactionCount({ address: this.d.clients.account.address, blockTag });
  }

  private async sign(p: Pending, call: Call | null): Promise<Version> {
    const { account, chainId } = this.d.clients;
    const raw = await account.signTransaction({
      type: "eip1559",
      chainId,
      to: call ? call.address : account.address,
      data: call
        ? encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args })
        : undefined,
      value: 0n,
      gas: p.gas,
      nonce: p.nonce,
      maxFeePerGas: p.fees.max,
      maxPriorityFeePerGas: p.fees.tip,
    });
    return { hash: keccak256(raw), raw, call };
  }
}

function landed(p: Pending, mined: Mined | null): Landed | null {
  return mined?.version.call && p.action
    ? { action: p.action, call: mined.version.call, receipt: mined.receipt }
    : null;
}
