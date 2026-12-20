import { useEffect, useRef, useState } from "react";
import { type WalletRow, walletList } from "../live/wallet/catalog.ts";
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

function WalletIcon() {
  return (
    <svg
      className="live-wallet-icon"
      width={28}
      height={28}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H18v3M4 7.5V17a2 2 0 0 0 2 2h12a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1H6.5A2.5 2.5 0 0 1 4 7.5Z" />
      <circle cx="15.5" cy="13.5" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

const isTouch = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

function Row({
  row,
  busy,
  touch,
  connect,
}: {
  row: WalletRow;
  busy: boolean;
  touch: boolean;
  connect: (rdns: string) => void;
}) {
  const d = row.detected;
  const name = row.kind === "catalog" ? row.entry.name : row.detected.info.name;
  const icon =
    row.kind === "other" && row.detected.info.icon ? (
      <img src={row.detected.info.icon} alt="" width={28} height={28} />
    ) : (
      <WalletIcon />
    );
  if (d) {
    return (
      <li>
        <button type="button" disabled={busy} onClick={() => connect(d.info.rdns)}>
          {icon}
          <span>{name}</span>
          {row.kind === "catalog" && <span className="live-wallet-tag">Detected</span>}
        </button>
      </li>
    );
  }
  if (row.kind !== "catalog") return null;
  const { entry } = row;
  const deep = touch && entry.mobileDeepLink ? entry.mobileDeepLink(location.href) : null;
  return (
    <li className="live-wallet-row">
      <span className="live-wallet-name">
        {icon}
        <span>{name}</span>
      </span>
      <span className="live-wallet-links">
        <a
          href={entry.installUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Install ${name}`}
        >
          Install
        </a>
        {deep && (
          <a href={deep} target="_blank" rel="noopener noreferrer" aria-label={`Open in ${name}`}>
            Open in {name}
          </a>
        )}
      </span>
    </li>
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

  const list = walletList(wallets, { walletConnectAvailable: false });
  const touch = open && isTouch();
  const connectTo = (rdns: string) => {
    setTried(true);
    void session.connect(rdns);
  };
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
      <p className="live-connect-intro">Choose a wallet. Closari never holds your keys.</p>
      <ul className="live-wallets">
        {list.rows.map((r) => (
          <Row
            key={r.kind === "catalog" ? r.entry.id : r.detected.info.uuid}
            row={r}
            busy={connecting}
            touch={touch}
            connect={connectTo}
          />
        ))}
        {list.walletConnect && (
          <li>
            <button type="button" disabled>
              <WalletIcon />
              <span>Other wallet (WalletConnect)</span>
            </button>
          </li>
        )}
      </ul>
      {list.others.length > 0 && (
        <>
          <h3 className="live-wallets-sub">Other detected wallets</h3>
          <ul className="live-wallets">
            {list.others.map((r) => (
              <Row
                key={r.kind === "other" ? r.detected.info.uuid : r.entry.id}
                row={r}
                busy={connecting}
                touch={touch}
                connect={connectTo}
              />
            ))}
          </ul>
        </>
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
