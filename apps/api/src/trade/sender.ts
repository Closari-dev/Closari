import { gas as gasRules } from "@closari/core";
import { withErrors } from "@closari/service";
import {
  type Abi,
  type Address,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };
/** A signed relayer transaction, not yet broadcast. `reserveWei` (gas limit × max fee) is its worst-case cost. */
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

const GWEI = 1_000_000_000n;

/** The relayer's transactions (spec §8.4 step 7): simulated from the relayer, the gas limit with its margin and never
 *  above the ceiling, the fee cap, the pending nonce. `prepare` signs locally so the hash is known (and stored) before
 *  the broadcast. The key stays inside the wallet client: it is never stored on this object, logged or returned. */
export class TxSender {
  readonly address: Address;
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
    const nonce = await c.getTransactionCount({ address: this.address, blockTag: "pending" });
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
    return { hash: keccak256(raw), raw, nonce, gas, maxFeePerGas, reserveWei: gas * maxFeePerGas };
  }

  broadcast(p: Prepared): Promise<Hex> {
    return this.o.client.sendRawTransaction({ serializedTransaction: p.raw });
  }
}
