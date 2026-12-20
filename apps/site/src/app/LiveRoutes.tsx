import {
  Component,
  type ComponentType,
  type ErrorInfo,
  lazy,
  type ReactNode,
  Suspense,
} from "react";
import { useLive } from "./context.ts";
import NotAvailable from "./NotAvailable.tsx";

export const LIVE_PATH = /^\/(terminal|portfolio|pool|staking|settlements|status|stats)(\/|$)/;

type View = ComponentType<{ route: string }>;
const LiveDesk = lazy(() => import("./LiveDesk.tsx"));
const Portfolio = lazy(() => import("./Portfolio.tsx"));
const Pool = lazy(() => import("./Pool.tsx"));
const Staking = lazy(() => import("./Staking.tsx"));
const Settlements = lazy(() => import("./Settlements.tsx"));
const Settlement = lazy(() => import("./Settlement.tsx"));
const Status = lazy(() => import("./Status.tsx"));
const Stats = lazy(() => import("./Stats.tsx"));

const TABLE: readonly [RegExp, View][] = [
  [/^\/terminal(\/[^/]*)?\/?$/, LiveDesk],
  [/^\/portfolio\/?$/, Portfolio],
  [/^\/pool\/?$/, Pool],
  [/^\/staking\/?$/, Staking],
  [/^\/settlements\/?$/, Settlements],
  [/^\/settlements\/[^/]+\/[^/]+\/?$/, Settlement],
  [/^\/status\/?$/, Status],
  [/^\/stats\/?$/, Stats],
];

/** A failed chunk load or render error shows NotAvailable instead of a blank page. */
class Boundary extends Component<{ children: ReactNode }, { error: unknown; failed: boolean }> {
  state = { error: null as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }
  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (import.meta.env.DEV) console.error(error, info.componentStack);
  }
  render() {
    return this.state.failed ? <NotAvailable error={this.state.error} /> : this.props.children;
  }
}

function Unknown() {
  return (
    <main className="terminal live-unavailable">
      <h1>Page unavailable.</h1>
      <a className="bracket" href="/terminal/nvda">
        <span>Open terminal</span>
      </a>
    </main>
  );
}

export default function LiveRoutes({ route }: { route: string }) {
  const { contractsError } = useLive();
  const path = route.split(/[?#]/)[0] ?? "/";
  const View = TABLE.find(([re]) => re.test(path))?.[1];
  return (
    <>
      {contractsError && (
        <div className="live-banner live-contracts" role="alert">
          <p className="live-flag">Notice · Network</p>
          <p>Contract addresses could not be read from the network.</p>
        </div>
      )}
      <Boundary key={path}>
        <Suspense
          fallback={
            <main className="terminal live-loading">
              <p className="ledger-empty">Loading…</p>
            </main>
          }
        >
          {View ? <View route={route} /> : <Unknown />}
        </Suspense>
      </Boundary>
    </>
  );
}
