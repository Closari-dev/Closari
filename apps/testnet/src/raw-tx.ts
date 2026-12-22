// What a signed transaction must be before it goes to the node.
import { isKnown, namesKnown } from "@closari/service";
import {
  type Address,
  getAddress,
  type Hex,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  type TransactionSerialized,
} from "viem";
import { CHAIN_ID } from "./config.ts";
import { refused } from "./errors.ts";

/** Longest signed transaction, in bytes. The longest one the site makes is about one kilobyte, and anvil keeps about
 *  four times its size on disk for ever. */
export const RAW_TX_MAX = 2_048;

export type CheckedTx = {
  raw: Hex;
  hash: Hex;
  from: Address;
  to: Address;
  data: Hex;
  nonce: number;
  /** The most it can take from the sender: value plus gas limit times the highest price. */
  cost: bigint;
};

/** The checks that need no node. Throws an RpcError that says which one failed. */
export async function checkRawTx(raw: Hex, maxGas: bigint): Promise<CheckedTx> {
  if (raw.length > 2 + 2 * RAW_TX_MAX) throw refused("it is too long");
  const kind = Number.parseInt(raw.slice(2, 4) || "0", 16);
  // An authorisation puts a contract's code into an account, which could then call anything: none are taken,
  // whoever signed them.
  if (kind === 4) throw refused("EIP-7702 authorisations are not supported here");
  if (kind !== 1 && kind !== 2 && kind < 0xc0) throw refused("its type is not supported");

  let tx: ReturnType<typeof parseTransaction>;
  let from: Address;
  try {
    tx = parseTransaction(raw);
    from = await recoverTransactionAddress({
      serializedTransaction: raw as TransactionSerialized,
    });
  } catch {
    throw refused("it cannot be read, or it is not signed");
  }
  // Another reader could take unusual bytes for another transaction. What passes here has one reading only: writing
  // the parsed fields again gives the same bytes.
  if (rewrite(tx) !== raw) throw refused("it is not in its standard form");

  if (tx.chainId !== CHAIN_ID) throw refused(`it is not signed for chain ${CHAIN_ID}`);
  if (tx.gas === undefined || tx.gas > maxGas) throw refused(`its gas limit is above ${maxGas}`);
  if (isKnown(from)) throw refused("everyone knows the key of this account; use one of your own");
  if (!tx.to) throw refused("contracts cannot be deployed here");
  const data = tx.data ?? "0x";
  if (namesKnown(data)) throw refused("it names an account whose key everyone knows");
  return {
    raw,
    hash: keccak256(raw),
    from: getAddress(from),
    to: getAddress(tx.to),
    data,
    nonce: tx.nonce ?? 0,
    cost: (tx.value ?? 0n) + tx.gas * (tx.maxFeePerGas ?? tx.gasPrice ?? 0n),
  };
}

function rewrite(tx: ReturnType<typeof parseTransaction>): Hex | null {
  try {
    const { r, s, v, yParity, ...fields } = tx as typeof tx & {
      r?: Hex;
      s?: Hex;
      v?: bigint;
      yParity?: number;
    };
    if (r === undefined || s === undefined) return null;
    const signature = v === undefined ? { r, s, yParity: yParity ?? 0 } : { r, s, v, yParity };
    return serializeTransaction(fields as never, signature as never);
  } catch {
    return null;
  }
}
