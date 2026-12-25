import { gas as gasRules } from "@closari/core";
import { LIVE_CHAIN_ID, withErrors } from "@closari/service";
import {
  type Abi,
  type Address,
  BaseError,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  type PublicClient,
  parseAbi,
  RpcRequestError,
  size,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };
/** A signed relayer transaction, not yet broadcast. `reserveWei` is its worst-case cost: gas limit × max fee, and on Base the
 *  fee for its data on the parent chain, which comes on top and which no field of the transaction limits. */
export type Prepared = {
  hash: Hex;
  raw: Hex;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  reserveWei: bigint;
};

/** The estimate with its margin is above RELAY_MAX_GAS. */
export class GasCeilingError extends Error {
  constructor(
    readonly estimate: bigint,
    readonly limit: bigint,
  ) {
    super("gas estimate above the relay ceiling");
    this.name = "GasCeilingError";
  }
}
/** MAX_FEE_GWEI is below what the next block can require: a transaction sent now could stick on its nonce. */
export class FeeCapError extends Error {
  constructor(
    readonly baseFeePerGas: bigint,
    readonly capPerGas: bigint,
  ) {
    super("fee cap below the base fee");
    this.name = "FeeCapError";
  }
}

/** Base's own contract for the fee of a transaction's data on the parent chain. */
const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F" as Address;
const gasPriceOracleAbi = parseAbi([
  "function getL1FeeUpperBound(uint256 unsignedTxSize) view returns (uint256)",
]);
const GWEI = 1_000_000_000n;
/** Base includes a transaction within a second or two. One that is still out after this long is the chain's to count. */
export const NONCE_KEPT_MS = 20_000;
/** The node read the transaction and said no. */
const answered = (e: unknown): boolean =>
  e instanceof BaseError && e.walk((x) => x instanceof RpcRequestError) !== null;

/** The relayer's transactions (spec §8.4 step 7): simulated from the relayer, the gas limit with its margin and never
 *  above the ceiling, the fee cap, the pending nonce. `prepare` signs locally so the hash is known (and stored) before
 *  the broadcast. The key stays inside the wallet client: it is never stored on this object, logged or returned. */
export class TxSender {
  readonly address: Address;
  /** The nonce after the last one sent, for a moment: on a chain without a public list of pending transactions (Base) a node
   *  may not count a transaction that waits at the sequencer, and may be some blocks behind. */
  private next: { nonce: number; until: number } | null = null;
  private readonly wallet: WalletClient;
  private readonly o: {
    client: PublicClient;
    gasMarginBps: number;
    maxGas: bigint;
    maxFeeGwei?: bigint;
  };

  constructor(opts: {
    client: PublicClient;
    rpcUrl: string;
    key: Hex;
    gasMarginBps: number;
    maxGas: bigint;
    maxFeeGwei?: bigint;
  }) {
    const { key, rpcUrl, ...rest } = opts;
    this.o = rest;
    const account = privateKeyToAccount(key);
    this.address = account.address;
    this.wallet = createWalletClient({
      account,
      chain: rest.client.chain,
      transport: http(rpcUrl),
    });
  }

  balance(): Promise<bigint> {
    return this.o.client.getBalance({ address: this.address });
  }

  /** Simulates and estimates from the relayer, checks the gas ceiling and the fee cap, and signs. Throws the revert,
   *  GasCeilingError or FeeCapError; nothing is broadcast. */
  async prepare(call: Call): Promise<Prepared> {
    const c = this.o.client;
    const req = { ...call, abi: withErrors(call.abi), account: this.address } as never;
    await c.simulateContract(req);
    const est = await c.estimateContractGas(req);
    // The limit is the estimate with the full margin (D34, never below 20%); a limit above the ceiling is refused,
    // never clamped.
    const gas = gasRules.gasLimit(est, BigInt(this.o.gasMarginBps));
    if (gas > this.o.maxGas) throw new GasCeilingError(est, gas);
    const [block, fees] = await Promise.all([c.getBlock(), c.estimateFeesPerGas()]);
    let maxFeePerGas = fees.maxFeePerGas;
    if (this.o.maxFeeGwei !== undefined) {
      const cap = this.o.maxFeeGwei * GWEI;
      // The next block's base fee can be 12.5% above this one's: a cap below that could leave the nonce stuck.
      const next = ((block.baseFeePerGas ?? 0n) * 9n + 7n) / 8n;
      if (cap < next) throw new FeeCapError(block.baseFeePerGas ?? 0n, cap);
      if (maxFeePerGas > cap) maxFeePerGas = cap;
    }
    const maxPriorityFeePerGas =
      // biome-ignore lint/complexity/useMathMinMax: bigints
      fees.maxPriorityFeePerGas < maxFeePerGas ? fees.maxPriorityFeePerGas : maxFeePerGas;
    const counted = await c.getTransactionCount({ address: this.address, blockTag: "pending" });
    const mine = this.next && Date.now() < this.next.until ? this.next.nonce : 0;
    const nonce = Math.max(counted, mine);
    const raw = await this.wallet.signTransaction({
      account: this.wallet.account,
      chain: c.chain,
      type: "eip1559",
      to: call.address,
      data: encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args }),
      gas,
      nonce,
      maxFeePerGas,
      maxPriorityFeePerGas,
    } as never);
    const reserveWei = gas * maxFeePerGas + (await this.dataFee(size(raw)));
    return { hash: keccak256(raw), raw, nonce, gas, maxFeePerGas, reserveWei };
  }

  /** The most that the parent chain's part can be for a transaction of so many bytes, with half as much again for a rise until
   *  the block. A read that fails fails the relay: a cost that is not known must not count as none. */
  private async dataFee(bytes: number): Promise<bigint> {
    if (this.o.client.chain?.id !== LIVE_CHAIN_ID) return 0n;
    const most = await this.o.client.readContract({
      address: GAS_PRICE_ORACLE,
      abi: gasPriceOracleAbi,
      functionName: "getL1FeeUpperBound",
      args: [BigInt(bytes)],
    });
    return (most * 3n) / 2n;
  }

  /** A send whose answer was lost may have arrived, so its nonce counts as used too; one that a node refused does not. After
   *  NONCE_KEPT_MS the chain knows better. */
  async broadcast(p: Prepared): Promise<Hex> {
    const used = { nonce: p.nonce + 1, until: Date.now() + NONCE_KEPT_MS };
    try {
      const hash = await this.o.client.sendRawTransaction({ serializedTransaction: p.raw });
      this.next = used;
      return hash;
    } catch (e) {
      if (answered(e)) this.next = null;
      else this.next = used;
      throw e;
    }
  }
}
