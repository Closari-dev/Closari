import type { ReactNode } from "react";
import { networkLabel } from "../live/chains.ts";
import { useLive } from "./context.ts";
import GeoBanner from "./GeoBanner.tsx";
import NetworkGuard from "./NetworkGuard.tsx";
import { TestMoney } from "./TestNetwork.tsx";
import "../terminal.css";
import "./pages.css";

export const CONNECT_TO_SEE = "Connect a wallet to see this account";

/** The frame of the portfolio, pool and staking pages: region banner, title, intro. */
export function Page({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: ReactNode;
  children: ReactNode;
}) {
  const { cfg } = useLive();
  return (
    <main className="terminal live-page">
      <GeoBanner />
      <header className="live-page-head">
        <p className="eyebrow">{networkLabel(cfg)}</p>
        <h1>{title}</h1>
        {intro && <p className="live-page-intro">{intro}</p>}
      </header>
      <TestMoney />
      {children}
    </main>
  );
}

export function Panel({
  title,
  label,
  className,
  children,
}: {
  title: string;
  /** For panels whose heading is not the accessible name. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`live-panel ${className ?? ""}`} aria-label={label ?? title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export type Figure = [label: string, value: string];

export function Figures({ rows }: { rows: readonly Figure[] }) {
  return (
    <dl className="live-figures">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Shown in place of account data without a wallet: the sentence and the connect button. */
export function ConnectPrompt() {
  return (
    <div className="live-connect-prompt">
      <p>{CONNECT_TO_SEE}</p>
      <NetworkGuard>{null}</NetworkGuard>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="live-empty">{children}</p>;
}
