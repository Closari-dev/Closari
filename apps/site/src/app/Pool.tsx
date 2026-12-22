import { housePoolAbi } from "@closari/core";
import { useState } from "react";
import { errorText } from "../live/api/client.ts";
import type { Account, Pool as PoolData } from "../live/api/types.ts";
import { flowErrorText } from "../live/desk.ts";
import {
  bpsToPct,
  etDateTime,
  etTime,
  formatShares,
  formatUsdg,
  parseUsdg,
  plainUnits,
} from "../live/format.ts";
import { geoBlockedText, requireAllowed } from "../live/geo.ts";
import {
  depositGate,
  heldShares,
  instantRoom,
  previewDeposit,
  previewInstant,
} from "../live/lp.ts";
import { claimWithdrawal, deposit, requestWithdraw, withdrawInstant } from "../live/tx/flows.ts";
import { SLIPPAGE_DEFAULT_BPS } from "../live/tx/order.ts";
import { ERROR_TEXT, TxError } from "../live/tx/send.ts";
import AmountForm, { OutcomeLine, useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { useApi, useBlockTime, useStreamChannel } from "./hooks.ts";
import NetworkGuard from "./NetworkGuard.tsx";
import { ConnectPrompt, Empty, Figures, Page, Panel } from "./PageParts.tsx";
import { DepositRisk, Opening, PoolInfo } from "./PoolPanels.tsx";

const REFRESH_MS = 30_000;
const SLIP = SLIPPAGE_DEFAULT_BPS;
const NO_FREE_CASH =
  "The pool does not have enough free cash for this instant withdrawal: queued withdrawals are paid first. A queued withdrawal has no exit fee.";

function Deposit({ pool, reload }: { pool: PoolData | null; reload(): void }) {
  const { geo, contracts, contractsError } = useLive();
  const blockTs = useBlockTime();
  const [raw, setRaw] = useState("");
  const act = useAction(reload);
  const assets = parseUsdg(raw);
  const gate = depositGate(pool?.depositFreezeFrom ?? null, blockTs);
  const preview =
    pool && assets !== null
      ? previewDeposit(assets, BigInt(pool.navDeposit), BigInt(pool.totalSupply))
      : null;

  // The region sentence first, then the freeze.
  let blocked = geoBlockedText(geo, "deposit");
  if (blocked === null && gate.kind === "frozen") {
    blocked = "Deposits are paused while today's markets trade.";
  } else if (blocked === null && gate.kind === "unknown") {
    blocked = "Reading the latest block…";
  }

  let reason: string | null = null;
  if (contractsError) reason = "Contract addresses could not be read from the network.";
  else if (!contracts) reason = "Reading contract addresses from the network…";
  else if (!pool) reason = "Reading the pool…";
  else if (assets === null && raw !== "") reason = "Enter an amount of USDG, up to 6 decimals.";
  else if (preview && "error" in preview) reason = ERROR_TEXT[preview.error] ?? null;

  return (
    <Panel title="Deposit">
      <AmountForm
        id="pool-deposit"
        label="USDG to deposit"
        unit="USDG"
        value={raw}
        onChange={(v) => {
          setRaw(v);
          act.clear();
        }}
        preview={
          preview && "shares" in preview && assets !== null
            ? [
                {
                  label: "Pool shares, at the API's deposit NAV",
                  value: formatShares(preview.shares),
                },
                { label: "Approval, if needed", value: `Exactly ${formatUsdg(assets)}` },
              ]
            : []
        }
        note={
          <>
            {gate.kind === "pausing" && (
              <p className="live-note">
                Deposits pause from {etTime(gate.from)} while today's markets trade.
              </p>
            )}
            <p className="live-note">
              The site re-reads the pool on chain before sending and asks for at least the shares at
              a {bpsToPct(SLIP)} limit below that.
            </p>
            <DepositRisk pool={pool} />
          </>
        }
        blocked={blocked}
        reason={reason}
        action="Deposit"
        busy={act.busy}
        disabled={assets === null}
        outcome={act.outcome}
        onSubmit={() => {
          if (assets === null) return;
          void act.run(async (d, onStep) => {
            requireAllowed(geo, "deposit");
            await deposit(d, assets, SLIP, onStep);
            setRaw("");
            return `Deposited ${formatUsdg(assets)}.`;
          });
        }}
      />
    </Panel>
  );
}

function instantError(e: unknown): string {
  if (e instanceof TxError && e.errorName === "InsufficientFreeCash") return NO_FREE_CASH;
  return flowErrorText(e);
}

function Withdraw({
  pool,
  held,
  reload,
}: {
  pool: PoolData | null;
  held: bigint | null;
  reload(): void;
}) {
  const { contracts, geo } = useLive();
  const [instantRaw, setInstantRaw] = useState("");
  const [queuedRaw, setQueuedRaw] = useState("");
  const instant = useAction(reload, instantError);
  const queued = useAction(reload);
  const instantShares = parseUsdg(instantRaw);
  const queuedShares = parseUsdg(queuedRaw);
  const fill = held !== null && held > 0n ? { label: "All", value: plainUnits(held, 6) } : null;

  const reasonFor = (shares: bigint | null, raw: string): string | null => {
    if (!contracts) return "Reading contract addresses from the network…";
    if (shares === null)
      return raw === "" ? null : "Enter a number of pool shares, up to 6 decimals.";
    if (held === null) return "Reading your pool shares…";
    if (shares > held) return `You hold ${formatShares(held)} pool shares.`;
    return null;
  };

  const out =
    pool && instantShares !== null
      ? previewInstant(
          instantShares,
          BigInt(pool.navInstant),
          BigInt(pool.totalSupply),
          pool.limits.exitFeeBps,
        )
      : null;
  const room = pool ? instantRoom(BigInt(pool.freeCash), BigInt(pool.queue.estimate)) : null;
  const queuedValue =
    pool && queuedShares !== null
      ? previewInstant(queuedShares, BigInt(pool.navInstant), BigInt(pool.totalSupply), 0).gross
      : null;

  return (
    <>
      <Panel title="Withdraw now">
        <AmountForm
          id="pool-instant"
          label="Pool shares to withdraw now"
          unit="shares"
          value={instantRaw}
          onChange={(v) => {
            setInstantRaw(v);
            instant.clear();
          }}
          fill={fill}
          preview={
            out
              ? [
                  { label: "Value at the instant NAV", value: formatUsdg(out.gross) },
                  {
                    label: `Exit fee, ${pool ? bpsToPct(pool.limits.exitFeeBps) : ""}`,
                    value: formatUsdg(out.fee),
                  },
                  { label: "You receive, estimate", value: formatUsdg(out.net) },
                ]
              : []
          }
          note={
            out && room !== null && out.net > room ? (
              <p className="live-warn" role="note">
                Free cash after queued withdrawals is {formatUsdg(room)}, so the pool would refuse
                this now. A queued withdrawal has no exit fee.
              </p>
            ) : null
          }
          blocked={geoBlockedText(geo, "withdrawInstant")}
          reason={reasonFor(instantShares, instantRaw)}
          action="Withdraw now"
          busy={instant.busy}
          disabled={instantShares === null}
          outcome={instant.outcome}
          onSubmit={() => {
            if (instantShares === null) return;
            void instant.run(async (d, onStep) => {
              await withdrawInstant(d, instantShares, SLIP, onStep);
              setInstantRaw("");
              return `Withdrew ${formatShares(instantShares)} pool shares.`;
            });
          }}
        />
      </Panel>
      <Panel title="Queued withdrawal">
        <AmountForm
          id="pool-queued"
          label="Pool shares to queue"
          unit="shares"
          value={queuedRaw}
          onChange={(v) => {
            setQueuedRaw(v);
            queued.clear();
          }}
          fill={fill}
          preview={
            queuedValue !== null
              ? [{ label: "Value now at the instant NAV", value: formatUsdg(queuedValue) }]
              : []
          }
          note={
            <p className="live-note">
              The queue is filled after the day's markets settle, oldest first, with no fee. A
              request cannot be cancelled.
            </p>
          }
          blocked={geoBlockedText(geo, "requestWithdraw")}
          reason={reasonFor(queuedShares, queuedRaw)}
          action="Request withdrawal"
          busy={queued.busy}
          disabled={queuedShares === null}
          outcome={queued.outcome}
          onSubmit={() => {
            if (queuedShares === null) return;
            void queued.run(async (d, onStep) => {
              await requestWithdraw(d, queuedShares, onStep);
              setQueuedRaw("");
              return `Queued ${formatShares(queuedShares)} pool shares.`;
            });
          }}
        />
      </Panel>
    </>
  );
}

function Owed({ owed, reload }: { owed: bigint; reload(): void }) {
  const { geo } = useLive();
  const act = useAction(reload);
  const blocked = geoBlockedText(geo, "claimWithdrawal");
  return (
    <Panel title="Owed payout">
      <Figures rows={[["Owed to this account", formatUsdg(owed)]]} />
      <p className="live-note">
        A queued payout whose USDG transfer was refused. Collect sends it to this account; if the
        transfer is refused again, it stays owed.
      </p>
      {blocked ? (
        <p className="ticket-error" role="status">
          {blocked}
        </p>
      ) : (
        <NetworkGuard>
          <button
            type="button"
            className="ticket-cta"
            disabled={act.busy}
            onClick={() =>
              void act.run(async (d, onStep) => {
                const hash = await claimWithdrawal(d, onStep);
                return hash === null ? "Nothing is owed on chain now." : "Collect sent.";
              })
            }
          >
            <span>{act.busy ? "Waiting for the wallet…" : "Collect"}</span>
          </button>
        </NetworkGuard>
      )}
      <OutcomeLine outcome={act.outcome} />
    </Panel>
  );
}

function Position({ account }: { account: Account }) {
  const lp = account.lp;
  // Unprocessed requests only (M5a accounts.get); paid ones leave the list.
  const requests = account.queuedRequests;
  return (
    <Panel title="Your pool shares">
      <Figures
        rows={[
          ["Pool shares", formatShares(BigInt(lp.balance))],
          ["Value at the instant NAV", formatUsdg(BigInt(lp.valueAtNavInstant))],
          ["Value at the deposit NAV", formatUsdg(BigInt(lp.valueAtNavDeposit))],
        ]}
      />
      {requests.length > 0 && (
        <div className="table-wrap">
          <table className="live-table">
            <caption>Your queued requests</caption>
            <thead>
              <tr>
                <th>Request</th>
                <th>Shares</th>
                <th>Requested</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td>#{r.id}</td>
                  <td>{formatShares(BigInt(r.shares))}</td>
                  <td>{r.requestedAt === null ? "—" : etDateTime(r.requestedAt)}</td>
                  <td>
                    {r.detailsUnavailable
                      ? "Waiting in the queue (details could not be read)"
                      : "Waiting in the queue"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

export default function Pool(_props: { route: string }) {
  const { api, reader, contracts, wallet, reorgEpoch } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  const pool = useApi(async () => (await api.pool()).data, [api, reorgEpoch], {
    refreshMs: REFRESH_MS,
  });
  useStreamChannel("pool", (m) => {
    if (m.type === "pool") pool.reload();
  });
  // Account details from the API; refreshed so a failed or slow read recovers.
  const acct = useApi(
    async () => (account ? (await api.account(account)).data : null),
    [api, account, reorgEpoch],
    { refreshMs: REFRESH_MS },
  );
  // Exits never wait on the API: the share balance and any owed payout are read on chain.
  const lpChain = useApi(
    async () =>
      account && contracts
        ? await reader.readContract({
            address: contracts.pool,
            abi: housePoolAbi,
            functionName: "balanceOf",
            args: [account],
          })
        : null,
    [reader, contracts, account, reorgEpoch],
    { refreshMs: REFRESH_MS },
  );
  const owed = useApi(
    async () =>
      account && contracts
        ? await reader.readContract({
            address: contracts.pool,
            abi: housePoolAbi,
            functionName: "owedWithdrawal",
            args: [account],
          })
        : null,
    [reader, contracts, account, reorgEpoch],
    { refreshMs: REFRESH_MS },
  );
  const reloadAll = () => {
    pool.reload();
    acct.reload();
    lpChain.reload();
    owed.reload();
  };
  const p = pool.data;
  const held = heldShares(acct.data?.lp.balance, lpChain.data);

  return (
    <Page
      title="House pool"
      intro="The pool is the USDG that funds every Closari market. Its depositors share its result: 80% of the trading fees, minus what traders win."
    >
      {p && <Opening pool={p} />}
      <div className="live-page-grid live-pool-grid">
        <div className="live-col live-actions">
          {owed.data !== null && owed.data !== undefined && owed.data > 0n && (
            <Owed owed={owed.data} reload={reloadAll} />
          )}
          <Deposit pool={p} reload={reloadAll} />
          <Withdraw pool={p} held={held} reload={reloadAll} />
        </div>
        <div className="live-col">
          {account ? (
            acct.data ? (
              <Position account={acct.data} />
            ) : (
              <Panel title="Your pool shares">
                {lpChain.data !== null && lpChain.data !== undefined && (
                  <Figures rows={[["Pool shares, read on chain", formatShares(lpChain.data)]]} />
                )}
                <Empty>
                  {acct.error
                    ? `Account details: ${errorText(acct.error)}`
                    : "Loading account details…"}
                </Empty>
              </Panel>
            )
          ) : (
            <Panel title="Your pool shares">
              <ConnectPrompt />
            </Panel>
          )}
          {p ? (
            <PoolInfo pool={p} />
          ) : (
            <Panel title="Pool return">
              <Empty>{pool.error ? errorText(pool.error) : "Loading…"}</Empty>
            </Panel>
          )}
        </div>
      </div>
    </Page>
  );
}
