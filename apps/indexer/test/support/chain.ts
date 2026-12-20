import { iLMSRMarketAbi } from "@closari/core";
import type { acct, Chain } from "@closari/keeper/anvil";
import { type Address, createWalletClient, http, parseAbi } from "viem";
import { foundry } from "viem/chains";

export const usdgAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function setFrozen(address account, bool v)",
  "function setFacetRemoved(bool v)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function name() view returns (string)",
]);
type Account = ReturnType<typeof acct>;

/** Sends with a fixed gas limit (anvil's estimate for a buy can fall short) and checks the receipt. */
export async function send(
  chain: Chain,
  a: Account,
  address: Address,
  abi: unknown,
  functionName: string,
  args: unknown[],
) {
  const w = createWalletClient({ account: a, chain: foundry, transport: http(chain.rpc) });
  const hash = await w.writeContract({
    address,
    abi,
    functionName,
    args,
    gas: 5_000_000n,
  } as never);
  const r = await chain.client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
}

export async function buy(
  chain: Chain,
  a: Account,
  usdg: Address,
  market: Address,
  outcome: number,
  shares: bigint,
  builder: Address = "0x0000000000000000000000000000000000000000",
) {
  await send(chain, a, usdg, usdgAbi, "approve", [market, 2n ** 255n]);
  return send(chain, a, market, iLMSRMarketAbi, "buy", [
    outcome,
    shares,
    2n ** 255n,
    2n ** 63n,
    builder,
  ]);
}
