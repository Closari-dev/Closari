import { withErrors } from "@closari/service";
import {
  type Abi,
  type Address,
  createWalletClient,
  type Hex,
  http,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

export type Call = { address: Address; abi: Abi; functionName: string; args: readonly unknown[] };

/** One transaction at a time from the relayer (spec §8.4 step 7): pending nonce, the gas margin, the fee cap.
 *  The key stays inside the wallet client: it is never stored on this object, logged or returned. */
export class TxSender {
  readonly address: Address;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly wallet: WalletClient;
  private readonly o: { client: PublicClient; gasMarginBps: number; maxFeeGwei?: bigint };

  constructor(opts: {
    client: PublicClient;
    rpcUrl: string;
    key: Hex;
    gasMarginBps: number;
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

  /** Simulates from the relayer, then sends; resolves with the hash once broadcast. */
  send(call: Call): Promise<Hex> {
    const run = async (): Promise<Hex> => {
      const req = { ...call, abi: withErrors(call.abi), account: this.address } as never;
      await this.o.client.simulateContract(req);
      const est = await this.o.client.estimateContractGas(req);
      const fees: { maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint } = {};
      if (this.o.maxFeeGwei !== undefined) {
        const cap = this.o.maxFeeGwei * 1_000_000_000n;
        const e = await this.o.client.estimateFeesPerGas();
        const maxFee = e.maxFeePerGas < cap ? e.maxFeePerGas : cap;
        fees.maxFeePerGas = maxFee;
        fees.maxPriorityFeePerGas =
          e.maxPriorityFeePerGas < maxFee ? e.maxPriorityFeePerGas : maxFee;
      }
      const nonce = await this.o.client.getTransactionCount({
        address: this.address,
        blockTag: "pending",
      });
      return this.wallet.writeContract({
        ...call,
        abi: withErrors(call.abi),
        gas: (est * (10_000n + BigInt(this.o.gasMarginBps))) / 10_000n,
        nonce,
        ...fees,
        chain: this.o.client.chain,
      } as never);
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }
}
