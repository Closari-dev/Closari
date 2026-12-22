// Test money: 0.05 test ETH and 1,000 test USDG, once a day per account and per connection.
import { type Logger, safeErrorText } from "@closari/service";
import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddress,
  parseAbi,
  zeroAddress,
} from "viem";
import { type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";
import { requireTestChain, WrongChainError } from "./chain.ts";
import { CHAIN_ID } from "./config.ts";
import { CODE, RpcError } from "./errors.ts";
import { type FaucetReply, faucetError } from "./faucet-reply.ts";
import type { FaucetStore } from "./faucet-store.ts";
import { isKnown } from "./known.ts";
import type { Upstream } from "./upstream.ts";

export const FAUCET_ETH_WEI = 50_000_000_000_000_000n;
/** 1,000 USDG at 6 decimals. */
export const FAUCET_USDG_UNITS = 1_000_000_000n;
/** People who may wait for their turn. */
const WAITING_MAX = 20;
const GWEI = 1_000_000_000n;
const TRANSFER_GAS = 21_000n;

const mintAbi = parseAbi(["function mint(address to, uint256 amount)"]);

export class Faucet {
  readonly address: Address;
  private readonly account: PrivateKeyAccount;
  private turn: Promise<unknown> = Promise.resolve();
  private waiting = 0;

  constructor(
    private readonly d: {
      node: Pick<Upstream, "request">;
      key: Hex;
      usdg: Address;
      store: FaucetStore;
      log: Logger;
    },
  ) {
    this.account = privateKeyToAccount(d.key);
    this.address = this.account.address;
  }

  async pay(input: unknown, client: string): Promise<FaucetReply> {
    if (typeof input !== "string" || !isAddress(input, { strict: false }))
      return faucetError("BAD_ADDRESS");
    const to = getAddress(input);
    if (to === zeroAddress) return faucetError("BAD_ADDRESS");
    if (isKnown(to) || to === this.address) return faucetError("REFUSED");
    const closed = this.closed(to, client);
    if (closed) return closed;
    if (this.waiting >= WAITING_MAX) return faucetError("BUSY", 10);
    this.waiting += 1;
    // One payment at a time: each reads its nonce after the one before it was handed to the node.
    const mine = this.turn.then(() => this.payNow(to, client));
    this.turn = mine.catch(() => {});
    try {
      return await mine;
    } catch (e) {
      this.d.log("error", "faucet payment failed", {
        error: e instanceof WrongChainError ? e.message : safeErrorText(e),
      });
      return faucetError("FAILED");
    } finally {
      this.waiting -= 1;
    }
  }

  private closed(to: Address, client: string): FaucetReply | null {
    const s = this.d.store.status(to, client);
    if (s === "open") return null;
    return faucetError(s === "already" ? "ALREADY" : "DAY_FULL", this.d.store.untilTomorrow());
  }

  private async payNow(to: Address, client: string): Promise<FaucetReply> {
    const { node, store, usdg, log } = this.d;
    // Asked again: the same person may have been waiting twice.
    const closed = this.closed(to, client);
    if (closed) return closed;
    await requireTestChain(node);
    if ((await node.request("eth_getCode", [to, "latest"])) !== "0x") return faucetError("REFUSED");
    const mint = encodeFunctionData({
      abi: mintAbi,
      functionName: "mint",
      args: [to, FAUCET_USDG_UNITS],
    });
    const estimate = big(
      await node.request("eth_estimateGas", [{ from: this.address, to: usdg, data: mint }]),
    );
    const mintGas = (estimate * 5n) / 4n;
    const head = (await node.request("eth_getBlockByNumber", ["latest", false])) as {
      baseFeePerGas?: unknown;
    };
    const fee = 2n * big(head.baseFeePerGas ?? "0x0") + GWEI;
    const balance = big(await node.request("eth_getBalance", [this.address, "latest"]));
    if (balance < FAUCET_ETH_WEI + (TRANSFER_GAS + mintGas) * fee) {
      log("error", "the faucet has too little test ETH left; top it up", { faucet: this.address });
      return faucetError("FAILED");
    }
    const nonce = Number(
      big(await node.request("eth_getTransactionCount", [this.address, "pending"])),
    );
    const fees = { type: "eip1559", chainId: CHAIN_ID, maxFeePerGas: fee } as const;
    const signed = [
      await this.account.signTransaction({
        ...fees,
        maxPriorityFeePerGas: GWEI,
        nonce,
        to,
        value: FAUCET_ETH_WEI,
        gas: TRANSFER_GAS,
      }),
      await this.account.signTransaction({
        ...fees,
        maxPriorityFeePerGas: GWEI,
        nonce: nonce + 1,
        to: usdg,
        data: mint,
        gas: mintGas,
      }),
    ];
    store.claim(to, client);
    const sent: Hex[] = [];
    try {
      for (const raw of signed)
        sent.push((await node.request("eth_sendRawTransaction", [raw])) as Hex);
    } catch (e) {
      // The node said no: the person may try again. No answer at all: it may have been taken, so the day stays used.
      if (e instanceof RpcError && e.code !== CODE.UPSTREAM) store.release(to, client);
      throw e;
    }
    log("info", "test money sent", { to, ethTx: sent[0], usdgTx: sent[1] });
    return {
      status: 200,
      body: {
        ethTx: sent[0] as Hex,
        usdgTx: sent[1] as Hex,
        ethWei: FAUCET_ETH_WEI.toString(),
        usdgUnits: FAUCET_USDG_UNITS.toString(),
      },
    };
  }
}

function big(v: unknown): bigint {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v))
    throw new RpcError(CODE.UPSTREAM, "The test network gave an answer that cannot be read.");
  return BigInt(v);
}
