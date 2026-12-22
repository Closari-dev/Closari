import { housePoolAbi, poolCopy } from "@closari/core";
import { useState } from "react";
import { errorText } from "../live/api/client.ts";
import type { Account, Pool as PoolData } from "../live/api/types.ts";
import { flowErrorText } from "../live/desk.ts";
import {
  bpsToPct,
  etDateTime,
  formatShares,
  formatUsdg,
  parseUsdg,
  plainUnits,
} from "../live/format.ts";
import { geoBlockedText } from "../live/geo.ts";
import { heldShares, instantRoom, previewInstant } from "../live/lp.ts";
import { claimWithdrawal, requestWithdraw, withdrawInstant } from "../live/tx/flows.ts";
import { SLIPPAGE_DEFAULT_BPS } from "../live/tx/order.ts";
import { TxError } from "../live/tx/send.ts";
import AmountForm, { OutcomeLine, useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { useApi, useStreamChannel } from "./hooks.ts";
import NetworkGuard from "./NetworkGuard.tsx";
import { Empty, Figures, Page, Panel } from "./PageParts.tsx";
import { PoolInfo } from "./PoolPanels.tsx";

const REFRESH_MS = 30_000;
const SLIP = SLIPPAGE_DEFAULT_BPS;
const NO_FREE_CASH =
  "The pool does not have enough free cash for this instant withdrawal: queued withdrawals are paid first. A queued withdrawal has no exit fee.";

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
          ["Value, open markets at their worst case", formatUsdg(BigInt(lp.valueAtNavInstant))],
          ["Value, open markets at their best case", formatUsdg(BigInt(lp.valueAtNavDeposit))],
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

/** Only for an account that holds pool shares, has a queued request or is owed a payout: the ways out. */
function Holder({
  account,
  held,
  owed,
  pool,
  reload,
}: {
  account: Account | null;
  held: bigint;
  owed: bigint;
  pool: PoolData | null;
  reload(): void;
}) {
  return (
    <div className="live-page-grid live-pool-holder">
      <div className="live-col">
        {account ? (
          <Position account={account} />
        ) : (
          <Panel title="Your pool shares">
            <Figures rows={[["Pool shares, read on chain", formatShares(held)]]} />
          </Panel>
        )}
        {held > 0n && <p className="live-risk">{poolCopy.EXITS_SHIFT_RISK}</p>}
      </div>
      <div className="live-col live-actions">
        {owed > 0n && <Owed owed={owed} reload={reload} />}
        {held > 0n && <Withdraw pool={pool} held={held} reload={reload} />}
      </div>
    </div>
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
  const owes = owed.data !== null && owed.data > 0n;
  const queued = (acct.data?.queuedRequests.length ?? 0) > 0;
  // Pool shares are read on chain and from the API; only when both fail is it unknown whether there are any.
  const unread = account !== null && held === null && !!acct.error && !!lpChain.error;

  return (
    <Page
      title="House pool"
      intro={`Every market gets its budget from one pool of USDG. ${poolCopy.POOL_FUNDING}`}
    >
      {unread && (
        <p className="live-warn live-page-warn">
          Your pool shares could not be read. Try again soon.
        </p>
      )}
      {account && (owes || queued || (held !== null && held > 0n)) && (
        <Holder
          account={acct.data}
          held={held ?? 0n}
          owed={owed.data ?? 0n}
          pool={p}
          reload={reloadAll}
        />
      )}
      {p ? (
        <PoolInfo pool={p} />
      ) : (
        <Panel title="Size">
          <Empty>{pool.error ? errorText(pool.error) : "Loading…"}</Empty>
        </Panel>
      )}
    </Page>
  );
}
