import { type Hex, isAddressEqual, keccak256 } from "viem";
import { STAKING } from "./chain.ts";

/** Whether `code`, read at the address that a factory names for staking, is Closari's staking contract. At Base's reserved address
 *  that takes the code of the record. A chain of our own has its contract at another address, and any code there is ours. */
export function isOurStaking(address: Hex, code: Hex | undefined): boolean {
  if (code === undefined || code === "0x") return false;
  return !isAddressEqual(address, STAKING.address) || keccak256(code) === STAKING.codeHash;
}
