import { createContext, useContext } from "react";
import type { Address, PublicClient } from "viem";
import type { ApiClient } from "../live/api/client.ts";
import type { Stream, StreamStatus } from "../live/api/stream.ts";
import type { Status } from "../live/api/types.ts";
import type { Contracts } from "../live/chain/discover.ts";
import type { ReadSettings } from "../live/chain/settings.ts";
import type { LiveConfig } from "../live/config.ts";
import type { GeoState } from "../live/geo.ts";
import type { Action, Current } from "../live/tx/actions.ts";
import type { FlowDeps } from "../live/tx/flows.ts";
import type { TxStep } from "../live/tx/send.ts";
import type { Session, SessionState } from "../live/wallet/session.ts";

export type Started = { deps: FlowDeps; action: Action };

export type Live = {
  cfg: LiveConfig;
  api: ApiClient;
  stream: Stream;
  reader: PublicClient;
  /** The reader of the actions: it asks again while the nodes put a call off. */
  patient: PublicClient;
  /** An action is waiting for a node, or the API, that puts it off. */
  isPutOff: boolean;
  contracts: Contracts | null;
  contractsError: boolean;
  session: Session;
  wallet: SessionState;
  onRightChain: boolean;
  isMarket: (m: Address) => Promise<boolean>;
  settings: ReadSettings;
  geo: GeoState;
  /** False until the first /v1/geo answer or failure, so the banner does not flash on load. */
  geoChecked: boolean;
  status: Status | null;
  heartbeat: { indexedBlock: number | null; headBlock: number | null } | null;
  /** The stream socket's state; polling fallbacks run unless it is "open". */
  streamStatus: StreamStatus;
  reorgEpoch: number;
  steps: readonly TxStep[];
  /** The newest block with a confirmed transaction of this page; 0 before any. */
  ownBlock: number;
  /** The newest block that the API said it has indexed; 0 after a reorg. */
  indexed: { current: number };
  pushStep(s: TxStep): void;
  clearSteps(): void;
  openConnect(): void;
  /** The action that holds the app's one lock; null when none does. */
  action: Current | null;
  /** Takes the lock, or says why no action can start: no wallet, another chain, no contracts yet, another action. */
  startAction(label: string): Started | string;
};

export const LiveContext = createContext<Live | null>(null);

export function useLive(): Live {
  const live = useContext(LiveContext);
  if (!live) throw new Error("useLive must be used inside LiveRoot");
  return live;
}
