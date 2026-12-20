import type { ReactNode } from "react";
import { CHAIN_NAMES } from "../live/chains.ts";
import { useLive } from "./context.ts";

/** Wraps every write control: connect first, then the configured chain, then the children. */
export default function NetworkGuard({ children }: { children: ReactNode }) {
  const { wallet, onRightChain, openConnect, session, cfg } = useLive();
  if (wallet.status !== "connected") {
    const connecting = wallet.status === "connecting";
    return (
      <button
        type="button"
        className="bracket live-guard"
        onClick={openConnect}
        disabled={connecting}
      >
        <span>{connecting ? "Connecting…" : "Connect wallet"}</span>
      </button>
    );
  }
  if (!onRightChain) {
    return (
      <div className="live-guard-wrap">
        <button
          type="button"
          className="bracket live-guard"
          onClick={() => void session.switchChain()}
        >
          <span>Switch to {CHAIN_NAMES[cfg.chainId]}</span>
        </button>
        {wallet.error && (
          <p className="live-error" role="alert">
            {wallet.error}
          </p>
        )}
      </div>
    );
  }
  return <>{children}</>;
}
