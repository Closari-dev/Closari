import { type HermesClient, selectTier } from "@closari/hermes";
import type { Hex } from "viem";
import type { PriceChoice, PriceRequest, PriceSource } from "./source.ts";

export class HermesSource implements PriceSource {
  readonly kind = "hermes" as const;

  constructor(private readonly client: Pick<HermesClient, "fetchUpdateAt" | "latestUpdate">) {}

  async select(req: PriceRequest): Promise<PriceChoice | null> {
    const r = await selectTier(this.client, req.pythId, req.side, req.anchor, req.minTier);
    return r ? { tier: r.tier, updateData: r.update.updateData } : null;
  }

  async latest(req: Parameters<PriceSource["latest"]>[0]): Promise<Hex[] | null> {
    return (await this.client.latestUpdate(req.pythId))?.updateData ?? null;
  }
}
