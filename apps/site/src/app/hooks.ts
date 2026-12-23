import { lMSRMarketAbi } from "@closari/core";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { Address } from "viem";
import { type ApiClient, createApiClient } from "../live/api/client.ts";
import type { ApiMarket, History, Meta, Quote, StreamMessage } from "../live/api/types.ts";
import {
  addToBars,
  apiBlockTs,
  barsAfter,
  historyPoints,
  historyQuery,
  type LiveBar,
  laterTs,
  type Period,
  type Point,
  quoteRequest,
} from "../live/desk.ts";
import { createPacer, type Pacer, QUOTE_PACE } from "../live/pacer.ts";
import { createSettled, type Dated, type Settled } from "../live/settled.ts";
import { useLive } from "./context.ts";

type Loaded<T> = { data: T | null; error: unknown; loading: boolean };

/**
 * Runs `load` when `deps` change (clearing the previous data), every `refreshMs` if given, and on
 * `reload()`. Refreshes keep the last data; a failed refresh sets `error` beside it. Results of a
 * superseded run are dropped, and its signal is aborted.
 */
export function useApi<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  opts: { refreshMs?: number } = {},
): Loaded<T> & { reload(): void } {
  const [state, setState] = useState<Loaded<T>>({ data: null, error: null, loading: true });
  const loadRef = useRef(load);
  loadRef.current = load;
  const runRef = useRef<() => void>(() => {});
  const refreshMs = opts.refreshMs;

  // The caller owns the dependency list (plus refreshMs).
  useEffect(() => {
    let ctrl: AbortController | null = null;
    let alive = true;
    const run = () => {
      ctrl?.abort();
      const c = new AbortController();
      ctrl = c;
      setState((s) => (s.loading ? s : { ...s, loading: true }));
      loadRef.current(c.signal).then(
        (data) => {
          if (alive && ctrl === c) setState({ data, error: null, loading: false });
        },
        (error: unknown) => {
          if (alive && ctrl === c) setState((s) => ({ data: s.data, error, loading: false }));
        },
      );
    };
    setState({ data: null, error: null, loading: true });
    runRef.current = run;
    run();
    const timer = refreshMs ? setInterval(run, refreshMs) : null;
    return () => {
      alive = false;
      ctrl?.abort();
      if (timer) clearInterval(timer);
      runRef.current = () => {};
    };
  }, [...deps, refreshMs]);

  const reload = useCallback(() => runRef.current(), []);
  return { ...state, reload };
}

type SettledRead<T> = {
  data: T | null;
  error: unknown;
  /** False while the data may miss an own transaction. */
  settled: boolean;
  reload(): void;
};

/** Like useApi, for reads that must show the user's own transactions: see live/settled.ts. */
export function useSettled<T>(
  load: () => Promise<Dated<T | null>>,
  deps: readonly unknown[],
  opts: { refreshMs?: number; known?: () => number } = {},
): SettledRead<T> {
  const { ownBlock } = useLive();
  const [state, setState] = useState<Omit<SettledRead<T>, "reload">>({
    data: null,
    error: null,
    settled: true,
  });
  const latest = useRef({ load, known: opts.known, ownBlock });
  latest.current = { load, known: opts.known, ownBlock };
  const core = useRef<Settled | null>(null);
  const everyMs = opts.refreshMs;

  // The caller owns the dependency list (plus refreshMs).
  useEffect(() => {
    setState({ data: null, error: null, settled: true });
    const s = createSettled<T | null>(
      () => latest.current.load(),
      {
        onValue: (data, settled) => setState({ data, error: null, settled }),
        onError: (error) => setState((p) => ({ ...p, error })),
        onOutdated: () => setState((p) => ({ ...p, settled: false })),
        known: () => latest.current.known?.() ?? 0,
        everyMs,
      },
      latest.current.ownBlock,
    );
    core.current = s;
    return () => {
      core.current = null;
      s.stop();
    };
  }, [...deps, everyMs]);
  useEffect(() => core.current?.need(ownBlock), [ownBlock]);

  const reload = useCallback(() => core.current?.reload(), []);
  return { ...state, reload };
}

/**
 * What the API says about the connected account. The API reads its data before the block that it names, so an answer
 * counts as holding block B only when it names B or later and the API was known to be at B before the question.
 */
export function useAccountRead<T>(
  read: (api: ApiClient, account: Address) => Promise<{ data: T; meta: Meta }>,
  refreshMs: number,
): SettledRead<T> {
  const { api, wallet, reorgEpoch, indexed } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  return useSettled<T>(
    async () => {
      if (!account) return { value: null, block: Number.POSITIVE_INFINITY };
      const before = indexed.current;
      const { data, meta } = await read(api, account);
      const named = meta.indexedBlock ?? 0;
      indexed.current = Math.max(indexed.current, named);
      return { value: data, block: Math.min(before, named) };
    },
    [api, account, reorgEpoch],
    { refreshMs, known: () => indexed.current },
  );
}

/** The connected account's shares of each outcome of a market, read on the chain: a sale never waits for the API. */
export function useChainShares(
  market: Address,
  outcomes: number,
  refreshMs: number,
): SettledRead<bigint[]> {
  const { reader, wallet } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  return useSettled<bigint[]>(
    async () => {
      if (!account) return { value: null, block: Number.POSITIVE_INFINITY };
      const { number } = await reader.getBlock({ blockTag: "latest" });
      const value = await Promise.all(
        Array.from({ length: outcomes }, (_, i) =>
          reader.readContract({
            address: market,
            abi: lMSRMarketAbi,
            functionName: "shares",
            args: [account, i],
            blockNumber: number,
          }),
        ),
      );
      return { value, block: Number(number) };
    },
    [reader, market, outcomes, account],
    { refreshMs },
  );
}

/** Subscribes to one stream channel while mounted; `null` subscribes to nothing. */
export function useStreamChannel(
  channel: string | null,
  onMessage: (m: StreamMessage) => void,
): void {
  const { stream } = useLive();
  const cb = useRef(onMessage);
  cb.current = onMessage;
  useEffect(() => {
    if (!channel) return;
    return stream.subscribe(channel, (m) => cb.current(m));
  }, [stream, channel]);
}

type PriceHistory = {
  status: "ok" | "error" | "loading";
  points(outcome: number): Point[];
  /** A trade from the stream: on the chart at once; the API is asked again at the pacer's pace. */
  onTrade(t: { ts: number; pricesWad: string[] }): void;
};

/**
 * The market's price history: read once, then kept current by the stream's trades. A message that the page may have
 * missed is announced as a reorg, and the desk then starts anew; the paced reloads settle what is left, such as a trade
 * between the first read and the subscription.
 */
export function usePriceHistory(
  market: Pick<ApiMarket, "address" | "createdTs" | "haltTs">,
  period: Period,
  blockTs: number | null,
): PriceHistory {
  const { api } = useLive();
  const { address } = market;
  const [read, setRead] = useState<History["points"] | null>(null);
  const [failed, setFailed] = useState(false);
  const [bars, setBars] = useState<LiveBar[]>([]);
  const messages = useRef(0);
  const pacer = useRef<Pacer | null>(null);
  // The window at the time of the request, not on every block.
  const query = historyQuery(period, blockTs, market);
  const queryRef = useRef(query);
  queryRef.current = query;

  // biome-ignore lint/correctness/useExhaustiveDependencies: another period is another history
  useEffect(() => {
    let alive = true;
    setRead(null);
    setFailed(false);
    setBars([]);
    const load = async () => {
      const n = messages.current;
      try {
        const { points } = (await api.history(address, queryRef.current)).data;
        if (!alive) return;
        setRead(points);
        setBars((b) => barsAfter(b, points, n));
        setFailed(false);
      } catch (e) {
        if (alive) setFailed(true);
        throw e;
      }
    };
    const p = createPacer(load, { hidden: isHidden });
    pacer.current = p;
    document.addEventListener("visibilitychange", p.wake);
    p.ask();
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", p.wake);
      p.stop();
    };
  }, [api, address, period]);

  const { interval } = query;
  const onTrade = useCallback(
    (t: { ts: number; pricesWad: string[] }) => {
      messages.current += 1;
      const n = messages.current;
      setBars((b) => addToBars(b, t, interval, n));
      pacer.current?.ask();
    },
    [interval],
  );
  const points = useCallback(
    (outcome: number) => historyPoints(read ?? [], bars, outcome),
    [read, bars],
  );
  return { status: read ? "ok" : failed ? "error" : "loading", points, onTrade };
}

const isHidden = () => document.visibilityState === "hidden";
/** Typing is one change. */
const DEBOUNCE_MS = 300;

/**
 * The ticket's quote. A change by the user (or `renew`: after a fill, or for a new review) asks at once; `refresh`, the
 * moving prices, at the pacer's pace. A refusal keeps the last quote of the same order and is tried again.
 */
export function useQuote(
  order: {
    market: Address;
    side: "buy" | "sell";
    outcome: number;
    shares: bigint | null;
    account: Address | null;
    slippageBps: number;
  },
  trading: boolean,
  refresh: number,
  renew: number,
  /** Takes the block time of each answer. Block time only moves forward, so it holds for any market. */
  setBlockTs: Dispatch<SetStateAction<number | null>>,
): { quote: Quote | null; error: unknown } {
  const { cfg } = useLive();
  const { market, side, outcome, shares, account, slippageBps } = order;
  const key = `${market}|${side}|${outcome}|${shares ?? ""}|${account ?? ""}`;
  const [quote, setQuote] = useState<{ key: string; q: Quote } | null>(null);
  const [failure, setFailure] = useState<{ key: string; e: unknown } | null>(null);
  const pacer = useRef<Pacer | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `renew` and the slippage ask at once, too
  useEffect(() => {
    if (shares === null || !trading) return;
    const ctrl = new AbortController();
    const client = createApiClient(cfg.apiUrl, { signal: ctrl.signal });
    const load = async () => {
      try {
        const q = (await client.quote(market, quoteRequest({ outcome, shares, side, account })))
          .data;
        if (ctrl.signal.aborted) return;
        setQuote({ key, q });
        setFailure(null);
        setBlockTs((prev) => laterTs(prev, apiBlockTs({ quote: q })));
      } catch (e) {
        if (ctrl.signal.aborted) return;
        setFailure({ key, e });
        setBlockTs((prev) => laterTs(prev, apiBlockTs({ error: e })));
        throw e;
      }
    };
    const p = createPacer(load, { hidden: isHidden, ...QUOTE_PACE });
    const timer = setTimeout(() => {
      pacer.current = p;
      p.ask();
    }, DEBOUNCE_MS);
    document.addEventListener("visibilitychange", p.wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", p.wake);
      pacer.current = null;
      p.stop();
      ctrl.abort();
    };
  }, [market, outcome, shares, side, account, key, slippageBps, renew, trading, cfg.apiUrl]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each price update asks
  useEffect(() => pacer.current?.ask(), [refresh]);

  return {
    quote: quote?.key === key ? quote.q : null,
    error: failure?.key === key ? failure.e : null,
  };
}

const BLOCK_TIME_MS = 5_000;

/** The latest block timestamp in seconds (protocol time), refreshed every 5 s; null until read. */
export function useBlockTime(): number | null {
  const { reader } = useLive();
  const [ts, setTs] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    const read = () => {
      reader.getBlock({ blockTag: "latest" }).then(
        (b) => {
          if (alive) setTs(Number(b.timestamp));
        },
        () => {
          // keep the last value; the next tick tries again
        },
      );
    };
    read();
    const timer = setInterval(read, BLOCK_TIME_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [reader]);
  return ts;
}

/** The current pathname, following the site router (which dispatches popstate on navigation). */
export function usePath(): string {
  const [path, setPath] = useState(() => location.pathname);
  useEffect(() => {
    const sync = () => setPath(location.pathname);
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  return path;
}
