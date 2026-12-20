import { decodeAbiParameters, type Hex } from "viem";
import type { DecodedPrice } from "./types.ts";

const PRICE = [
  { name: "price", type: "int64" },
  { name: "conf", type: "uint64" },
  { name: "expo", type: "int32" },
  { name: "publishTime", type: "uint256" },
] as const;
const FEED = [
  {
    type: "tuple",
    components: [
      { name: "id", type: "bytes32" },
      { name: "price", type: "tuple", components: PRICE },
      { name: "emaPrice", type: "tuple", components: PRICE },
    ],
  },
  { type: "uint64" },
] as const;

/** MockPyth's update layout (devnet and tests): abi.encode(PriceFeed, uint64 prevPublishTime). No signature. */
export function decodeMockUpdate(h: Hex): DecodedPrice | null {
  try {
    const [feed, prev] = decodeAbiParameters(FEED, h);
    return {
      format: "mock",
      feedId: feed.id,
      price: feed.price.price.toString(),
      conf: feed.price.conf.toString(),
      expo: Number(feed.price.expo),
      publishTime: Number(feed.price.publishTime),
      prevPublishTime: Number(prev),
    };
  } catch {
    return null;
  }
}
