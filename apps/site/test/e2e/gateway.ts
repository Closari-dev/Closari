// The test network's gateway in front of the smoke's anvil, as visitors get it: the site is built with its address, so
// every read the site makes goes through its allowlist.

import type { Chain } from "@closari/keeper/anvil";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { loadTestnetConfig, openTestnet, serveTestnet } from "../../../testnet/src/index.ts";

export const GATEWAY_PORT = 18707;

export async function startGateway(chain: Chain, factory: Address) {
  const key = generatePrivateKey();
  await chain.test.setBalance({ address: privateKeyToAddress(key), value: 10n ** 21n });
  const cfg = loadTestnetConfig({
    RPC_URL: chain.rpc,
    FACTORY_ADDRESS: factory,
    TESTNET_PORT: String(GATEWAY_PORT),
    SITE_ORIGINS: "http://127.0.0.1:18703",
    FAUCET_PRIVATE_KEY: key,
  });
  const deps = await openTestnet(cfg, {
    log: (level, msg, fields) => {
      if (level === "error") console.error(`${msg} ${JSON.stringify(fields ?? {})}`);
    },
  });
  return serveTestnet(deps, { hostname: cfg.host, port: cfg.port });
}
