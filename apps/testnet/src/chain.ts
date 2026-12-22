import { CHAIN_ID } from "./config.ts";
import type { Upstream } from "./upstream.ts";

export class WrongChainError extends Error {
  constructor() {
    super(`the node is not on chain ${CHAIN_ID}`);
    this.name = "WrongChainError";
  }
}

/** Throws unless the node is on the test chain right now. */
export async function requireTestChain(node: Pick<Upstream, "request">): Promise<void> {
  const id = await node.request("eth_chainId", []);
  if (
    typeof id !== "string" ||
    !/^0x[0-9a-fA-F]{1,16}$/.test(id) ||
    BigInt(id) !== BigInt(CHAIN_ID)
  )
    throw new WrongChainError();
}
