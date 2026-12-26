// Which stock is behind each address that the factory lists? On Base the address is a view, and the stock token, whose events say
// when its multiplier changes, is behind it. An address that is not what core's list says is never listed by this keeper.
import {
  type AlertSink,
  type Logger,
  resolveStocks,
  StockMismatchError,
  safeErrorText,
} from "@closari/service";
import type { Address, PublicClient } from "viem";

export class Stocks {
  /** Address of our contracts → stock token. The same address where there is no view. */
  readonly known = new Map<Address, Address>();
  private readonly strange = new Set<Address>();

  constructor(
    private readonly o: {
      client: PublicClient;
      chainId: number;
      allowList: Address;
      log: Logger;
      alerts: AlertSink;
    },
  ) {}

  /** At the start: a mismatch among TOKENS is no reason to go on. */
  async start(tokens: readonly Address[]): Promise<void> {
    const found = await resolveStocks(
      this.o.client,
      this.o.chainId,
      this.o.allowList,
      tokens.map((address) => ({ address })),
    );
    for (const [view, token] of found) this.known.set(view, token);
  }

  /** Those that the event logs have named since. One that cannot be read now is asked again in the next tick, and until then it
   *  is not listed. */
  async learn(tokens: Iterable<Address>): Promise<void> {
    for (const t of tokens) {
      if (this.known.has(t) || this.strange.has(t)) continue;
      try {
        const all = [...this.known.keys(), t].map((address) => ({ address }));
        const token = (
          await resolveStocks(this.o.client, this.o.chainId, this.o.allowList, all)
        ).get(t);
        if (token) this.known.set(t, token);
      } catch (e) {
        if (!(e instanceof StockMismatchError)) {
          this.o.log("warn", "a stock's address was not looked up", {
            token: t,
            error: safeErrorText(e),
          });
          continue;
        }
        this.strange.add(t);
        this.o.alerts.raise("stockMismatch", t, "the keeper does not list this address", {
          token: t,
          why: e.message,
        });
      }
    }
  }
}
