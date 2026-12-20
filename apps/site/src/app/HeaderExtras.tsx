import { networkLabel } from "../live/chains.ts";
import AppNav from "./AppNav.tsx";
import { useLive } from "./context.ts";
import WalletButton from "./WalletButton.tsx";

export default function HeaderExtras() {
  const { cfg } = useLive();
  return (
    <div className="live-head-extras">
      <AppNav />
      <div className="live-head-tools">
        <span className="live-network">{networkLabel(cfg)}</span>
        <WalletButton />
      </div>
    </div>
  );
}
