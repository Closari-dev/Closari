// Where a visitor's transaction may go. The test network's stand-ins (USDG, the price feeds, the stock tokens, the
// beacon) have switches that anybody may call: one transaction could pause the test USDG or write a price. So only
// Closari's own contracts, the ordinary calls of USDG, and plain transfers pass. Nobody can deploy a contract here,
// which would reach those switches from the inside.
import { Lru } from "@closari/api/lru";
import type { ServiceContracts } from "@closari/service";
import { type Address, encodeFunctionData, type Hex, parseAbi, toFunctionSelector } from "viem";
import { refused } from "./errors.ts";
import type { Upstream } from "./upstream.ts";

export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as Address;

const isMarketAbi = parseAbi(["function isMarket(address m) view returns (bool)"]);

/** USDG without `mint` (the faucet's job) and without the stand-in's switches. */
const USDG_CALLS: ReadonlySet<string> = new Set(
  [
    "transfer(address,uint256)",
    "transferFrom(address,address,uint256)",
    "approve(address,uint256)",
    "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)",
    "receiveWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)",
  ].map((s) => toFunctionSelector(s)),
);

export type TargetContracts = Pick<
  ServiceContracts,
  "factory" | "pool" | "oracle" | "router" | "staking" | "usdg" | "clsr"
>;

export class Targets {
  private readonly open: ReadonlySet<string>;
  private readonly usdg: string;
  private readonly markets = new Lru<string, true>(20_000);

  constructor(
    private readonly c: TargetContracts,
    private readonly node: Pick<Upstream, "request">,
  ) {
    this.open = new Set(
      [c.factory, c.pool, c.oracle, c.router, c.staking, c.clsr, PERMIT2].flatMap((a) =>
        a === null ? [] : [a.toLowerCase()],
      ),
    );
    this.usdg = c.usdg.toLowerCase();
  }

  /** Throws unless a transaction with this target and data may be sent. */
  async check(to: Address, data: Hex): Promise<void> {
    const t = to.toLowerCase();
    if (t === this.usdg) {
      if (!USDG_CALLS.has(data.slice(0, 10).toLowerCase()))
        throw refused("this call of the test USDG is not open to visitors");
      return;
    }
    if (this.open.has(t) || this.markets.get(t)) return;
    const code = await this.node.request("eth_getCode", [to, "latest"]);
    if (code === "0x") {
      if (data !== "0x") throw refused("a plain transfer carries no data");
      return;
    }
    const answer = await this.node.request("eth_call", [
      {
        to: this.c.factory,
        data: encodeFunctionData({ abi: isMarketAbi, functionName: "isMarket", args: [to] }),
      },
      "latest",
    ]);
    if (typeof answer !== "string" || !/^0x0{63}1$/.test(answer))
      throw refused("only Closari's contracts and plain transfers are open to visitors");
    this.markets.set(t, true);
  }
}
