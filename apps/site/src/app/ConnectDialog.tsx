import { useEffect, useRef, useState } from "react";
import type { Discovered, WalletDiscovery } from "../live/wallet/discovery.ts";
import { useLive } from "./context.ts";

export function CloseIcon() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="m6 6 12 12m0-12L6 18" />
    </svg>
  );
}

export default function ConnectDialog({
  open,
  onClose,
  discovery,
}: {
  open: boolean;
  onClose: () => void;
  discovery: WalletDiscovery;
}) {
  const { session, wallet } = useLive();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const [wallets, setWallets] = useState<Discovered[]>(() => discovery.list());
  const [tried, setTried] = useState(false);

  useEffect(() => {
    setWallets(discovery.list());
    return discovery.subscribe(() => setWallets(discovery.list()));
  }, [discovery]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (open && !d.open) {
      opener.current = document.activeElement;
      setTried(false);
      discovery.refresh();
      setWallets(discovery.list());
      d.showModal();
    } else if (!open && d.open) d.close();
  }, [open, discovery]);

  // Close once the wallet connects.
  useEffect(() => {
    if (open && wallet.status === "connected") onClose();
  }, [open, wallet.status, onClose]);

  const connecting = wallet.status === "connecting";
  const error = tried && !connecting ? wallet.error : null;

  return (
    <dialog
      ref={dialog}
      className="review-modal live-connect"
      aria-labelledby="live-connect-title"
      onClose={() => {
        onClose();
        if (opener.current instanceof HTMLElement) opener.current.focus({ preventScroll: true });
      }}
    >
      <div className="modal-top">
        <p className="eyebrow">Wallet</p>
        <button type="button" aria-label="Close" onClick={() => dialog.current?.close()}>
          <CloseIcon />
        </button>
      </div>
      <h2 id="live-connect-title">Connect wallet</h2>
      {wallets.length === 0 ? (
        <p className="live-connect-empty">
          No browser wallet found. Install a wallet extension that supports Robinhood Chain, then
          reload.
        </p>
      ) : (
        <ul className="live-wallets">
          {wallets.map((w) => (
            <li key={w.info.uuid}>
              <button
                type="button"
                disabled={connecting}
                onClick={() => {
                  setTried(true);
                  void session.connect(w.info.rdns);
                }}
              >
                {w.info.icon && <img src={w.info.icon} alt="" width={28} height={28} />}
                <span>{w.info.name}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {connecting && <p className="live-connect-note">Confirm in your wallet.</p>}
      {error && (
        <p className="live-error" role="alert">
          {error}
        </p>
      )}
    </dialog>
  );
}
