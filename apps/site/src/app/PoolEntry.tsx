// The landing page's entry to the pool: one sentence and, before the opening, the progress (M8c). It stays free of
// @closari/core, so the landing page does not load the proof verifier.
import { formatUnits6, formatUsdg } from "../live/format.ts";
import { openingView } from "../live/lp.ts";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";

const REFRESH_MS = 60_000;

export default function PoolEntry() {
  const { api } = useLive();
  const pool = useApi(async () => (await api.pool()).data, [api], { refreshMs: REFRESH_MS });
  // Without an answer the link and its sentence stand alone.
  const view = pool.data ? openingView(pool.data.opening) : null;
  return (
    <a className="hero-pool" href="/pool">
      <span className="hero-pool-text">
        <span className="bracket">
          <span>Pool</span>
        </span>{" "}
        Users fund every market and share the result, gains and losses.
      </span>
      {view && (
        <>
          <progress
            className="live-progress"
            max={100}
            value={view.percent}
            aria-label="Opening amount reached"
          />
          <span className="hero-pool-text">
            {view.reached
              ? `Opening amount of ${formatUsdg(view.amount)} reached. No market is listed yet.`
              : `${formatUnits6(view.held)} of ${formatUsdg(view.amount)} to open`}
          </span>
        </>
      )}
    </a>
  );
}
