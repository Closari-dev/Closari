// Contract discovery from the factory alone (D33): @closari/service's discoverAll, run over the chain port. discoverAll
// needs only readContract and getCode, so a small adapter reuses it as is.
import { discoverAll, type ServiceContracts } from "@closari/service";
import type { Address, PublicClient } from "viem";
import type { ChainPort, ReadCall } from "./port.ts";

export type ChainContracts = ServiceContracts;

/** The part of a viem PublicClient that discoverAll uses, answered by the port. */
export const portClient = (port: ChainPort): PublicClient =>
  ({
    readContract: (c: ReadCall) => port.read(c),
    getCode: (q: { address: Address }) => port.code(q.address),
  }) as unknown as PublicClient;

/** pool, oracle, router, calendar and allowList from the factory; staking, USDC and CLSR after them. */
export const discoverFromPort = (port: ChainPort, factory: Address): Promise<ChainContracts> =>
  discoverAll(portClient(port), factory);
