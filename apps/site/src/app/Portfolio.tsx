import type { Address } from "viem";
import { ApiError, errorText } from "../live/api/client.ts";
import type { Account, BuilderInfo, DeferredClaim, Meta } from "../live/api/types.ts";
import { tradingEnded } from "../live/clock.ts";
import { CONTRACTS_ERROR, CONTRACTS_LOADING, ENDED, SETTLING, terminalPath } from "../live/desk.ts";
import {
  etDateTime,
  exactUsdg,
  formatShares,
  formatUsdg,
  localClock,
  shortAddress,
} from "../live/format.ts";
import { allows, geoBlockedText } from "../live/geo.ts";
import { FORMAT_OF } from "../live/markets.ts";
import {
  builderMarkets,
  claimMarkets,
  DEFERRED_TEXT,
  hasAccruals,
  marketName,
  outcomeLabel,
  pnlTotals,
} from "../live/portfolio.ts";
import { claim, claimBuilder } from "../live/tx/flows.ts";
import { KEEPER_PAYS } from "../voids.js";
import { OutcomeLine, useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { useAccountRead, useBlockTime } from "./hooks.ts";
import NetworkGuard from "./NetworkGuard.tsx";
import { ConnectPrompt, Empty, Figures, Page, Panel } from "./PageParts.tsx";

const REFRESH_MS = 30_000;
const STATE_TEXT = { TRADING: "Trading", RESOLVED: "Resolved", VOIDED: "Voided" } as const;

/** An account that never was a builder has no record: that is an answer, not a failure to try again. */
function noRecord(e: unknown): { data: null; meta: Meta } {
  if (!(e instanceof ApiError && e.code === "NOT_FOUND")) throw e;
  return { data: null, meta: { apiVersion: "1", chainId: 0, indexedBlock: null, headBlock: null } };
}

function signedUsdg(v: bigint): string {
  return v > 0n ? `+${formatUsdg(v)}` : formatUsdg(v);
}

function Positions({ account }: { account: Account }) {
  const blockTs = useBlockTime();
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
                <th>State</th>
                <th>Trading ends</th>
              </tr>
            </thead>
            <tbody>
              {held.map((p) => {
                const shares = BigInt(p.shares);
                const local = localClock(p.haltTs);
                const name = `${FORMAT_OF[p.kind]} · ${p.date}`;
                return (
                  <tr key={`${p.market}:${p.outcome}`}>
                    <td>
                      {p.ticker ? (
                        <a
                          href={terminalPath(p.ticker, {
                            format: FORMAT_OF[p.kind],
                            market: p.market,
                          })}
                        >
                          {p.ticker} · {name}
                        </a>
                      ) : (
                        `${shortAddress(p.market)} · ${name}`
                      )}
                    </td>
                    <td>{outcomeLabel(p.kind, p.outcome)}</td>
                    <td>{formatShares(shares)}</td>
                    <td>{tradingEnded(p, blockTs) ? ENDED : STATE_TEXT[p.state]}</td>
                    <td>
                      {etDateTime(p.haltTs)}
                      {local && ` (${local} your time)`}
                    </td>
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

/** The claims come from the API and can be there before the chain has named the contracts. Until then a click would send
 *  nothing, so the buttons wait and this says why. */
function ContractsNote() {
  const { contracts, contractsError } = useLive();
  if (contracts) return null;
  return (
    <p className="live-note" role="status">
      {contractsError ? CONTRACTS_ERROR : CONTRACTS_LOADING}
    </p>
  );
}

export function Claims({
  account,
  deferred,
  reload,
}: {
  account: Account;
  /** From /v1/positions: claims whose USDC transfer was refused. */
  deferred: DeferredClaim[];
  reload(): void;
}) {
  const { wallet, onRightChain, geo, contracts } = useLive();
  const act = useAction(reload);
  const entries = account.claimable.filter((c) => BigInt(c.amount) > 0n);
  const markets = claimMarkets(entries);
  const blocked = geoBlockedText(geo, "claim");
  const ready = wallet.status === "connected" && onRightChain && allows(geo, "claim");
  // Without the contracts' addresses a click would send nothing.
  const waits = act.busy || contracts === null;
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
              const name = marketName(c.market, account.positions);
              const isDeferred = deferred.some(
                (d) => d.market.toLowerCase() === c.market.toLowerCase(),
              );
              return (
                <li key={c.market}>
                  <div className="live-claim-row">
                    <span>{name}</span>
                    <b>{exactUsdg(BigInt(c.amount))}</b>
                    {ready && (
                      <button
                        type="button"
                        className="bracket"
                        disabled={waits}
                        onClick={() => send([c.market], name)}
                        aria-label={`Claim ${name}`}
                      >
                        <span>Claim</span>
                      </button>
                    )}
                  </div>
                  {isDeferred && <p className="live-warn">{DEFERRED_TEXT}</p>}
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
                  disabled={waits || markets.length === 0}
                  onClick={() => send(markets, markets.length === 1 ? "1 market" : "all markets")}
                >
                  <span>{act.busy ? "Waiting for the wallet…" : "Claim all"}</span>
                </button>
              </NetworkGuard>
            )}
            {ready && <ContractsNote />}
            <p className="live-note">
              Each claim is its own transaction. Before each one the site reads the market's
              claimable amount on chain and skips markets with nothing to claim.
            </p>
          </div>
        </>
      )}
      <p className="live-note">{KEEPER_PAYS}</p>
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
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {account.pnl.map((r) => (
                  <tr key={r.market}>
                    <td>{marketName(r.market, account.positions)}</td>
                    <td>{formatUsdg(BigInt(r.paid))}</td>
                    <td>{formatUsdg(BigInt(r.received))}</td>
                    <td>{formatUsdg(BigInt(r.claimed))}</td>
                    <td>
                      {r.result === null
                        ? "Not final yet"
                        : `${signedUsdg(BigInt(r.result))}${r.basis === "ESTIMATE" ? " · estimate at the latest prices" : ""}`}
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

function Builder({
  info,
  positions,
  reload,
}: {
  info: BuilderInfo;
  positions: Account["positions"];
  reload(): void;
}) {
  const { contracts } = useLive();
  const act = useAction(reload);
  const markets = builderMarkets(info);
  const claimable = new Set(markets.map((m) => m.toLowerCase()));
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
                <td>{marketName(a.market, positions)}</td>
                <td>{formatUsdg(BigInt(a.fees))}</td>
                <td>{formatUsdg(BigInt(a.amount))}</td>
                <td>
                  {a.claimed
                    ? "Claimed"
                    : claimable.has(a.market.toLowerCase())
                      ? "Claimable"
                      : "Not claimable yet"}
                </td>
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
            disabled={act.busy || contracts === null || markets.length === 0}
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
        <ContractsNote />
        {markets.length === 0 && <p className="live-note">Nothing is claimable yet.</p>}
      </div>
      <OutcomeLine outcome={act.outcome} />
    </Panel>
  );
}

function Summary({ account }: { account: Account }) {
  const { status } = useLive();
  const cap = status ? ` of ${status.relay.caps.perAccount}` : "";
  return (
    <Panel title="Pool and relay">
      <Figures
        rows={[
          ["Pool shares", formatShares(BigInt(account.lp.balance))],
          ["Pool shares at the instant NAV", formatUsdg(BigInt(account.lp.valueAtNavInstant))],
          ["Owed pool payout", formatUsdg(BigInt(account.lp.owedWithdrawal))],
          ["Relays used today", `${account.relaysToday}${cap}`],
        ]}
      />
      <p className="live-note">
        <a href="/pool">House pool</a> · <a href="/staking">Staking</a>
      </p>
    </Panel>
  );
}

export default function Portfolio(_props: { route: string }) {
  const { wallet } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  const acct = useAccountRead((api, who) => api.account(who), REFRESH_MS);
  // Anyone may be a builder; an account that never was one has no accruals (or no record).
  const builder = useAccountRead<BuilderInfo | null>(
    (api, who) => api.builder(who).catch(noRecord),
    REFRESH_MS,
  );
  // /v1/accounts carries no deferred flag; /v1/positions lists deferred claims.
  const held = useAccountRead((api, who) => api.positions(who), REFRESH_MS);
  const reload = () => {
    acct.reload();
    builder.reload();
    held.reload();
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
            {!acct.settled && <p className="live-note">{SETTLING}</p>}
            <Positions account={a} />
            <Totals account={a} />
          </div>
          <div className="live-col live-actions">
            <Claims account={a} deferred={held.data?.deferred ?? []} reload={reload} />
            {builder.data && hasAccruals(builder.data) && (
              <Builder info={builder.data} positions={a.positions} reload={reload} />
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
