import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import type { Address } from "viem";
import { createApiClient } from "../live/api/client.ts";
import { createStream, reopenWatch, type StreamStatus } from "../live/api/stream.ts";
import type { Status } from "../live/api/types.ts";
import { createPatientReader, createReader } from "../live/chain/client.ts";
import {
  type Contracts,
  createMarketCheck,
  discover,
  discoveryRetryMs,
} from "../live/chain/discover.ts";
import {
  API_PATIENCE,
  askAgain,
  isApiPutOff,
  isPutOff as isNodePutOff,
  NODE_PATIENCE,
} from "../live/chain/patience.ts";
import { createSettingsReader } from "../live/chain/settings.ts";
import type { LiveConfig } from "../live/config.ts";
import { notReadyText } from "../live/desk.ts";
import { type GeoState, geoState } from "../live/geo.ts";
import { createActions, otherActionText } from "../live/tx/actions.ts";
import { createWalletDiscovery } from "../live/wallet/discovery.ts";
import { createSession } from "../live/wallet/session.ts";
import ConnectDialog from "./ConnectDialog.tsx";
import { type Live, LiveContext, type Started } from "./context.ts";
import ListingNotice from "./ListingNotice.tsx";
import { TestBanner } from "./TestNetwork.tsx";
import TxTracker from "./TxTracker.tsx";
import "./app.css";

const GEO_MS = 300_000;
const STATUS_MS = 30_000;

/** Outside the component: the paper pages have no LiveRoot, and what was sent before them is still under way. */
const actions = createActions();

export default function LiveRoot({
  cfg,
  banner,
  path,
  children,
}: {
  cfg: LiveConfig;
  /** The place above the page's header for the test network's strip and the notice about the next listing. */
  banner: Element | null;
  path: string;
  children: ReactNode;
}) {
  const [isPutOff, setIsPutOff] = useState(false);
  const core = useMemo(() => {
    let waiting = 0;
    const onWait = (isWaiting: boolean) => {
      waiting += isWaiting ? 1 : -1;
      setIsPutOff(waiting > 0);
    };
    const api = createApiClient(cfg.apiUrl);
    const stream = createStream(cfg.apiUrl);
    const reader = createReader(cfg);
    const patient = createPatientReader(cfg, onWait);
    const discovery = createWalletDiscovery();
    const session = createSession(cfg, discovery);
    const isMarket = createMarketCheck(reader, cfg.factory);
    return { api, stream, reader, patient, discovery, session, isMarket, onWait };
  }, [cfg]);
  const { api, stream, reader, patient, discovery, session, isMarket, onWait } = core;

  const [contracts, setContracts] = useState<Contracts | null>(null);
  const [contractsError, setContractsError] = useState(false);
  const [wallet, setWallet] = useState(() => session.state());
  const [geo, setGeo] = useState<GeoState>({ kind: "unknown" });
  const [geoChecked, setGeoChecked] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [heartbeat, setHeartbeat] = useState<Live["heartbeat"]>(null);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("closed");
  const [reorgEpoch, setReorgEpoch] = useState(0);
  const { steps, ownBlock, current } = useSyncExternalStore(actions.subscribe, actions.get);
  // Another page, or none with live parts. An action that has not asked the wallet yet ends with its page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `path` is the page
  useLayoutEffect(() => () => actions.leave(), [path]);
  const indexed = useRef(0);
  const [connectOpen, setConnectOpen] = useState(false);
  // Forgotten on a reorg: the day can be listed again at the same addresses with other strikes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reorgEpoch` starts a new cache
  const settings = useMemo(() => createSettingsReader(reader, cfg), [reader, cfg, reorgEpoch]);

  // The same for the actions, which wait for an answer. What the pages have read already is not read again. Of the API only
  // what may be asked for twice: a signed order goes to the relay once.
  const patience = useMemo(() => {
    const node = { isLater: isNodePutOff, onWait, patience: NODE_PATIENCE };
    const late = { isLater: isApiPutOff, onWait, patience: API_PATIENCE };
    return {
      reader: patient,
      isMarket: (m: Address) => askAgain(() => isMarket(m), node),
      settings: (m: Address) => askAgain(() => settings(m), node),
      api: {
        ...api,
        build: (...a: Parameters<typeof api.build>) => askAgain(() => api.build(...a), late),
        linkKey: (...a: Parameters<typeof api.linkKey>) => askAgain(() => api.linkKey(...a), late),
      },
    };
  }, [api, patient, isMarket, settings, onWait]);

  // Contract discovery runs once per session (discover itself does not cache). A failure is shown
  // and retried with backoff (2 s doubling to 30 s) until it succeeds, which clears the error.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = (failures: number) => {
      discover(reader, cfg.factory).then(
        (c) => {
          if (!alive) return;
          setContracts(c);
          setContractsError(false);
        },
        () => {
          if (!alive) return;
          setContractsError(true);
          timer = setTimeout(() => attempt(failures + 1), discoveryRetryMs(failures));
        },
      );
    };
    attempt(0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [reader, cfg.factory]);

  useEffect(() => {
    setWallet(session.state());
    const off = session.subscribe(setWallet);
    void session.reconnect();
    return off;
  }, [session]);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Without an answer nothing can be bought, deposited or staked: a failed read is repeated soon.
    let failures = 0;
    const again = (ms: number) => {
      timer = setTimeout(read, ms);
    };
    const read = () =>
      void api.geo().then(
        (r) => {
          if (!alive) return;
          setGeo(geoState(r.data, false));
          setGeoChecked(true);
          failures = 0;
          again(GEO_MS);
        },
        () => {
          if (!alive) return;
          setGeo(geoState(null, true));
          setGeoChecked(true);
          again(discoveryRetryMs(failures));
          failures += 1;
        },
      );
    read();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api]);

  useEffect(() => {
    let alive = true;
    const read = () =>
      api.status().then(
        (r) => {
          if (alive) setStatus(r.data);
        },
        () => {
          // keep the last answer; views that need fresh status read it themselves
        },
      );
    void read();
    const timer = setInterval(read, STATUS_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api]);

  useEffect(() => {
    // Registered before the first subscribe, which opens the socket and reports "connecting".
    // A reopen after a drop may have missed a reorg message: reload as on a reorg.
    const reopened = reopenWatch();
    const restart = () => {
      indexed.current = 0;
      setReorgEpoch((e) => e + 1);
    };
    const offSocket = stream.onStatus((s) => {
      setStreamStatus(s);
      if (reopened(s)) restart();
    });
    const offStatus = stream.subscribe("status", (m) => {
      if (m.type !== "heartbeat") return;
      indexed.current = Math.max(indexed.current, m.indexedBlock ?? 0);
      setHeartbeat({ indexedBlock: m.indexedBlock, headBlock: m.headBlock });
    });
    const offReorg = stream.onReorg(restart);
    return () => {
      offSocket();
      offStatus();
      offReorg();
    };
  }, [stream]);

  useEffect(
    () => () => {
      stream.close();
      discovery.stop();
    },
    [stream, discovery],
  );

  const openConnect = useCallback(() => setConnectOpen(true), []);
  const closeConnect = useCallback(() => setConnectOpen(false), []);

  const onRightChain = wallet.status === "connected" && wallet.chainId === cfg.chainId;

  const value = useMemo<Live>(() => {
    const startAction = (label: string): Started | string => {
      const wc = session.walletClient();
      const { account } = wallet;
      if (!onRightChain || !contracts || !account || !wc)
        return notReadyText({ onRightChain, contracts, contractsError });
      const isSameWallet = () => {
        const s = session.state();
        return s.status === "connected" && s.account === account && s.chainId === cfg.chainId;
      };
      const action = actions.begin(label, isSameWallet);
      if (!action) return otherActionText(actions.get().current ?? { label, isAsked: false });
      const { gate } = action;
      return { deps: { ...patience, wallet: wc, account, contracts, cfg, gate }, action };
    };
    return {
      cfg,
      api,
      stream,
      reader,
      patient,
      isPutOff,
      contracts,
      contractsError,
      session,
      wallet,
      onRightChain,
      isMarket,
      settings,
      geo,
      geoChecked,
      status,
      heartbeat,
      streamStatus,
      reorgEpoch,
      steps,
      ownBlock,
      indexed,
      pushStep: actions.pushStep,
      clearSteps: actions.clearSteps,
      openConnect,
      action: current,
      startAction,
    };
  }, [
    cfg,
    api,
    stream,
    reader,
    patient,
    isPutOff,
    patience,
    contracts,
    contractsError,
    session,
    wallet,
    onRightChain,
    isMarket,
    settings,
    geo,
    geoChecked,
    status,
    heartbeat,
    streamStatus,
    reorgEpoch,
    steps,
    ownBlock,
    current,
    openConnect,
  ]);

  return (
    <LiveContext.Provider value={value}>
      {banner &&
        createPortal(
          <>
            <TestBanner />
            <ListingNotice path={path} />
          </>,
          banner,
        )}
      {children}
      <ConnectDialog open={connectOpen} onClose={closeConnect} discovery={discovery} />
      <TxTracker />
    </LiveContext.Provider>
  );
}
