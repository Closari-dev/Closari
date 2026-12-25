// The public test network's own parts: the strip on every page, and the way to test money on the app's pages. They
// exist on chain 31337 only. The build puts its chain id in place of the env read, so a build for Base does not even
// carry this code (bundle-check.mjs --mainnet); the configuration is asked as well when it runs.
import { useEffect, useRef, useState } from "react";
import { askFaucet, type FaucetState, faucetText } from "../live/faucet.ts";
import { useLive } from "./context.ts";

export function TestBanner() {
  const { cfg } = useLive();
  if (import.meta.env.VITE_CLOSARI_CHAIN_ID !== "31337" || cfg.chainId !== 31337) return null;
  return (
    <p className="live-testnet-banner" role="note">
      Test network. Real prices, test money, no real value.
    </p>
  );
}

export function TestMoney() {
  const { cfg } = useLive();
  if (import.meta.env.VITE_CLOSARI_CHAIN_ID !== "31337" || cfg.chainId !== 31337) return null;
  return <Panel />;
}

function Panel() {
  const { cfg, wallet, session, openConnect, reader } = useLive();
  const { account } = wallet;
  const [faucet, setFaucet] = useState<FaucetState>({ kind: "idle" });
  const [added, setAdded] = useState<boolean | null>(null);
  // An answer for one account must not show under another.
  const asked = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new account starts anew
  useEffect(() => {
    asked.current = null;
    setFaucet({ kind: "idle" });
    setAdded(null);
  }, [account]);

  const get = async () => {
    if (!account || !cfg.faucetUrl) return;
    asked.current = account;
    setFaucet({ kind: "waiting" });
    const answer = await askFaucet({ url: cfg.faucetUrl, account, reader });
    if (asked.current === account) setFaucet(answer);
  };
  const text = faucetText(faucet);
  return (
    <section className="live-banner live-testnet" aria-label="Test network">
      <p className="live-flag">Test network</p>
      <p>
        Everything here is test money.
        {account
          ? " Add the network to your wallet, then get test ETH for fees and test USDC to trade with."
          : " Connect a wallet to try it."}
      </p>
      <div className="live-testnet-actions">
        {account ? (
          <>
            <button
              type="button"
              className="bracket"
              onClick={async () => setAdded(await session.addChain())}
            >
              <span>Add the test network to your wallet</span>
            </button>
            {cfg.faucetUrl && (
              <button
                type="button"
                className="bracket"
                disabled={faucet.kind === "waiting"}
                onClick={() => void get()}
              >
                <span>Get test money</span>
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            className="bracket"
            disabled={wallet.status === "connecting"}
            onClick={openConnect}
          >
            <span>Connect a wallet</span>
          </button>
        )}
      </div>
      <p className="live-testnet-state" role="status">
        {text ?? (added ? "The test network is in your wallet." : "")}
      </p>
      {added === false && wallet.error && (
        <p className="live-error" role="alert">
          {wallet.error}
        </p>
      )}
    </section>
  );
}
