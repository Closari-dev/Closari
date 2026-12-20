import { useEffect, useId, useRef, useState } from "react";
import { shortAddress } from "../live/format.ts";
import { useLive } from "./context.ts";

export default function WalletButton() {
  const { wallet, session, openConnect } = useLive();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        toggle.current?.focus();
      }
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  useEffect(() => {
    if (wallet.status !== "connected") setOpen(false);
  }, [wallet.status]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(t);
  }, [copied]);

  if (wallet.status !== "connected" || !wallet.account) {
    const connecting = wallet.status === "connecting";
    return (
      <button
        type="button"
        className="bracket live-wallet-button"
        onClick={openConnect}
        disabled={connecting}
      >
        <span>{connecting ? "Connecting…" : "Connect wallet"}</span>
      </button>
    );
  }

  const account = wallet.account;
  return (
    <div className="live-wallet" ref={root}>
      <button
        ref={toggle}
        type="button"
        className="bracket live-wallet-button"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={`Wallet ${account}`}
        title={account}
        onClick={() => setOpen(!open)}
      >
        <span className="live-mono">{shortAddress(account)}</span>
      </button>
      <div className="live-wallet-menu" id={menuId} hidden={!open}>
        {wallet.walletName && <p className="eyebrow">{wallet.walletName}</p>}
        <p className="live-mono live-wallet-address">{account}</p>
        <button
          type="button"
          onClick={() => {
            navigator.clipboard?.writeText(account).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? "Copied" : "Copy address"}
        </button>
        <button
          type="button"
          onClick={() => {
            session.disconnect();
            setOpen(false);
          }}
        >
          Disconnect
        </button>
        <p className="live-note">Your wallet may still list this site as connected.</p>
      </div>
    </div>
  );
}
