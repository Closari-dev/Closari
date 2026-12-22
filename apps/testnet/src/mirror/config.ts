import {
  type AlertWebhooks,
  alertWebhooks,
  envReader,
  isKnown,
  ServiceConfigError,
} from "@closari/service";
import type { Address, Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import assets from "../../../../contracts/config/assets.4663.json" with { type: "json" };

/** The real Chainlink proxies on chain 4663, by ticker. */
export const REAL_FEEDS: Readonly<Record<string, Address>> = Object.fromEntries(
  Object.entries(assets.assets).map(([ticker, a]) => [ticker, a.clFeed as Address]),
);

export type MirrorConfig = {
  sourceRpcUrl: string;
  rpcUrl: string;
  factory: Address;
  privateKey: Hex;
  everySeconds: number;
  alertWebhooks: AlertWebhooks;
};

/** Secrets (the key, a key inside either RPC URL, the webhook) never appear in messages. */
export function loadMirrorConfig(env: Record<string, string | undefined>): MirrorConfig {
  const r = envReader(env);
  const f = r.req("FACTORY_ADDRESS");
  const key = r.req("MIRROR_PRIVATE_KEY");
  if (key) {
    try {
      if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("shape");
      // Everyone could use up the nonces of a public key.
      if (isKnown(privateKeyToAddress(key as Hex)))
        r.problems.push("MIRROR_PRIVATE_KEY must not be one of anvil's public test keys");
    } catch {
      r.problems.push("MIRROR_PRIVATE_KEY must be a private key, 32 bytes of hex");
    }
  }
  const cfg: MirrorConfig = {
    sourceRpcUrl: r.req("SOURCE_RPC_URL"),
    rpcUrl: r.req("RPC_URL"),
    factory: f ? r.addr("FACTORY_ADDRESS", f) : ("0x" as Address),
    privateKey: key as Hex,
    everySeconds: r.int("MIRROR_SECONDS", 15, 5),
    alertWebhooks: alertWebhooks(r),
  };
  if (r.problems.length) throw new ServiceConfigError("price mirror", r.problems);
  return cfg;
}
