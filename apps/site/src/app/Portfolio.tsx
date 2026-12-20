import type { Address } from "viem";
import { errorText } from "../live/api/client.ts";
import type { Account, BuilderInfo } from "../live/api/types.ts";
import { markValue, terminalPath } from "../live/desk.ts";
import { etDateTime, formatShares, formatUsdg, wadToCents } from "../live/format.ts";
import { allows, geoBlockedText } from "../live/geo.ts";
import { FORMAT_OF } from "../live/markets.ts";
import {
  builderMarkets,
  claimMarkets,
  DEFERRED_TEXT,
  hasAccruals,
  outcomeLabel,
  pnlTotals,
} from "../live/portfolio.ts";
import { claim, claimBuilder } from "../live/tx/flows.ts";
import { OutcomeLine, useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { useApi } from "./hooks.ts";
import NetworkGuard from "./NetworkGuard.tsx";
import { ConnectPrompt, Empty, Figures, Page, Panel } from "./PageParts.tsx";

const REFRESH_MS = 30_000;
const STATE_TEXT = { TRADING: "Trading", RESOLVED: "Resolved", VOIDED: "Voided" } as const;

function signedUsdg(v: bigint): string {
  return v > 0n ? `+${formatUsdg(v)}` : formatUsdg(v);
}

function Positions({ account }: { account: Account }) {
  const held = account.positions.filter((p) => BigInt(p.shares) > 0n);
  return (
    <Panel title="Positions">
      {held.length === 0 ? (
        <Empty>No open positions.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="live-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Outcome</th>
                <th>Shares</th>
                <th>Mark</th>
                <th>Value at mark</th>
                <th>State</th>
                <th>Trading halts</th>
              </tr>
            </thead>
            <tbody>
              {held.map((p) => {
                const shares = BigInt(p.shares);
                const est = p.markIsEstimate ? " · estimate" : "";
                return (
                  <tr key={`${p.market}:${p.outcome}`}>
                    <td>
                      <a
                        href={terminalPath(p.ticker, {
                          format: FORMAT_OF[p.kind],
                          market: p.market,
                        })}
                      >
                        {p.ticker} · {FORMAT_OF[p.kind]} · {p.date}
                      </a>
                    </td>
                    <td>{outcomeLabel(p.kind, p.outcome)}</td>
                    <td>{formatShares(shares)}</td>
                    <td>{p.markWad === null ? "—" : `${wadToCents(BigInt(p.markWad))}${est}`}</td>
                    <td>
                      {p.markWad === null
                        ? "—"
                        : `${formatUsdg(markValue(shares, BigInt(p.markWad)))}${est}`}
                    </td>
                    <td>{STATE_TEXT[p.state]}</td>
                    <td>{etDateTime(p.haltTs)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function Claims({ account, reload }: { account: Account; reload(): void }) {
  const { wallet, onRightChain, geo } = useLive();
  const act = useAction(reload);
  const entries = account.claimable.filter((c) => BigInt(c.amount) > 0n);
  const markets = claimMarkets(entries);
  const blocked = geoBlockedText(geo, "claim");
  const ready = wallet.status === "connected" && onRightChain && allows(geo, "claim");
  const send = (list: Address[], what: string) =>
    void act.run(async (d, onStep) => {
      const hashes = await claim(d, list, onStep);
      if (hashes.length === 0) return "Nothing is claimable on chain right now.";
      return hashes.length === 1 ? `Claim sent for ${what}.` : `${hashes.length} claims sent.`;
    });

  return (
    <Panel title="Claims">
      {entries.length === 0 ? (
        <Empty>Nothing to claim.</Empty>
      ) : (
        <>
          <ul className="live-claims">
            {entries.map((c) => {
              const name = `${c.ticker} ${c.date}`;
              return (
                <li key={`${c.market}:${c.status}`}>
                  <div className="live-claim-row">
                    <span>{name}</span>
                    <b>{formatUsdg(BigInt(c.amount))}</b>
                    {ready && (
                      <button
                        type="button"
                        className="bracket"
                        disabled={act.busy}
                        onClick={() => send([c.market], name)}
                        aria-label={`Claim ${name}`}
                      >
                        <span>Claim</span>
                      </button>
                    )}
                  </div>
                  {c.status === "deferred" && <p className="live-warn">{DEFERRED_TEXT}</p>}
                </li>
              );
            })}
          </ul>
          <div className="live-panel-actions">
            {blocked ? (
              <p className="ticket-error" role="status">
                {blocked}
              </p>
            ) : (
              <NetworkGuard>
                <button
                  type="button"
                  className="ticket-cta"
                  disabled={act.busy || markets.length === 0}
                  onClick={() => send(markets, markets.length === 1 ? "1 market" : "all markets")}
                >
                  <span>{act.busy ? "Waiting for the wallet…" : "Claim all"}</span>
                </button>
              </NetworkGuard>
            )}
            <p className="live-note">
              Each claim is its own transaction. Before each one the site reads the market's
              claimable amount on chain and skips markets with nothing to claim.
            </p>
          </div>
        </>
      )}
      <OutcomeLine outcome={act.outcome} />
    </Panel>
  );
}

function Totals({ account }: { account: Account }) {
  const t = pnlTotals(account.pnl);
  return (
    <Panel title="Activity totals (analytics, not used for payouts)" label="Activity totals">
      {account.pnl.length === 0 ? (
        <Empty>No activity yet.</Empty>
      ) : (
        <>
          <Figures
            rows={[
              ["Paid", formatUsdg(t.paid)],
              ["Received from sales", formatUsdg(t.received)],
              ["Claimed", formatUsdg(t.claimed)],
              [
                "Result at final",
                t.resultAtFinal === null ? "Not final yet" : signedUsdg(t.resultAtFinal),
              ],
            ]}
          />
          <div className="table-wrap">
            <table className="live-table">
              <thead>
                <tr>
                  <th>Market</th>
                  <th>Paid</th>
                  <th>Received</th>
                  <th>Claimed</th>
                  <th>Result at final</th>
                </tr>
              </thead>
              <tbody>
                {account.pnl.map((r) => (
                  <tr key={r.market}>
                    <td>
                      {r.ticker} {r.date}
                    </td>
                    <td>{formatUsdg(BigInt(r.paid))}</td>
                    <td>{formatUsdg(BigInt(r.received))}</td>
                    <td>{formatUsdg(BigInt(r.claimed))}</td>
                    <td>
                      {r.resultAtFinal === null
                        ? "Not final yet"
                        : signedUsdg(BigInt(r.resultAtFinal))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}

function Builder({ info, reload }: { info: BuilderInfo; reload(): void }) {
  const act = useAction(reload);
  const markets = builderMarkets(info);
  return (
    <Panel title="Builder rebates">
      <div className="table-wrap">
        <table className="live-table">
          <thead>
            <tr>
              <th>Market</th>
              <th>Fees routed</th>
              <th>Rebate</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {info.accruals.map((a) => (
              <tr key={a.market}>
                <td>
                  {a.ticker} {a.date}
                </td>
                <td>{formatUsdg(BigInt(a.fees))}</td>
                <td>{formatUsdg(BigInt(a.amount))}</td>
                <td>{a.claimed ? "Claimed" : a.claimable ? "Claimable" : "Not claimable yet"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="live-panel-actions">
        <NetworkGuard>
          <button
            type="button"
            className="ticket-cta"
            disabled={act.busy || markets.length === 0}
            onClick={() =>
              void act.run(async (d, onStep) => {
                await claimBuilder(d, markets, onStep);
                return "Builder rebate claim sent.";
              })
            }
          >
            <span>{act.busy ? "Waiting for the wallet…" : "Claim builder rebates"}</span>
          </button>
        </NetworkGuard>
        {markets.length === 0 && <p className="live-note">Nothing is claimable yet.</p>}
      </div>
      <OutcomeLine outcome={act.outcome} />
    </Panel>
  );
}

function Summary({ account }: { account: Account }) {
  return (
    <Panel title="Pool and relay">
      <Figures
        rows={[
          ["Pool shares", formatShares(BigInt(account.lp.shares))],
          ["Pool shares at the instant NAV", formatUsdg(BigInt(account.lp.valueAtInstant))],
          ["Owed pool payout", formatUsdg(BigInt(account.lp.owedWithdrawal))],
          ["Relayed orders today", `${account.relaysToday.used} of ${account.relaysToday.cap}`],
        ]}
      />
      <p className="live-note">
        <a href="/pool">House pool</a> · <a href="/staking">Staking</a>
      </p>
    </Panel>
  );
}

export default function Portfolio(_props: { route: string }) {
  const { api, wallet, reorgEpoch } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  const acct = useApi(
    async () => (account ? (await api.account(account)).data : null),
    [api, account, reorgEpoch],
    { refreshMs: REFRESH_MS },
  );
  // Anyone may be a builder; an account that never was one has no accruals (or no record).
  const builder = useApi(
    async () => (account ? (await api.builder(account)).data : null),
    [api, account, reorgEpoch],
  );
  const reload = () => {
    acct.reload();
    builder.reload();
  };

  if (!account) {
    return (
      <Page title="Portfolio">
        <Panel title="Account">
          <ConnectPrompt />
        </Panel>
      </Page>
    );
  }
  const a = acct.data;
  return (
    <Page title="Portfolio" intro={<span className="live-mono">{account}</span>}>
      {a ? (
        <div className="live-page-grid">
          <div className="live-col">
            <Positions account={a} />
            <Totals account={a} />
          </div>
          <div className="live-col live-actions">
            <Claims account={a} reload={reload} />
            {builder.data && hasAccruals(builder.data) && (
              <Builder info={builder.data} reload={reload} />
            )}
            <Summary account={a} />
          </div>
        </div>
      ) : (
        <Panel title="Account">
          <Empty>{acct.error ? errorText(acct.error) : "Loading…"}</Empty>
        </Panel>
      )}
    </Page>
  );
}
