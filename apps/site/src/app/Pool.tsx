import { poolCopy } from "@closari/core";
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
  signedUsdg,
} from "../live/format.ts";
import { geoBlockedText } from "../live/geo.ts";
import { heldShares, instantRoom, previewInstant } from "../live/lp.ts";
import {
  datedPoolState,
  type ExitFigures,
  exitFigures,
  requestRefusal,
} from "../live/pool-state.ts";
import { claimWithdrawal, requestWithdraw, withdrawInstant } from "../live/tx/flows.ts";
import { minOut, SLIPPAGE_DEFAULT_BPS } from "../live/tx/order.ts";
import { TxError } from "../live/tx/send.ts";
import AmountForm, { OutcomeLine, useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { useAccountRead, useApi, useSettled, useStreamChannel } from "./hooks.ts";
import NetworkGuard from "./NetworkGuard.tsx";
import { Empty, type Figure, Figures, Page, Panel } from "./PageParts.tsx";
import Deposit, { minimumsText } from "./PoolDeposit.tsx";
import { PoolInfo } from "./PoolPanels.tsx";

const REFRESH_MS = 30_000;
/** The figures that decide about money. */
const CHAIN_MS = 10_000;
const SLIP = SLIPPAGE_DEFAULT_BPS;
const NO_FREE_CASH =
  "The pool does not have enough free cash for this instant withdrawal: queued withdrawals are paid first. A queued withdrawal has no exit fee.";

function instantError(e: unknown): string {
  if (e instanceof TxError && e.errorName === "InsufficientFreeCash") return NO_FREE_CASH;
  return flowErrorText(e);
}

function Withdraw({
  pool,
  figures: f,
  held,
  reload,
}: {
  pool: PoolData | null;
  figures: ExitFigures | null;
  held: bigint | null;
  reload(): void;
}) {
  const { geo } = useLive();
  const [instantRaw, setInstantRaw] = useState("");
  const [queuedRaw, setQueuedRaw] = useState("");
  const instant = useAction(reload, instantError);
  const queued = useAction(reload);
  const instantShares = parseUsdg(instantRaw);
  const queuedShares = parseUsdg(queuedRaw);
  const fill = held !== null && held > 0n ? { label: "All", value: plainUnits(held, 6) } : null;

  const reasonFor = (shares: bigint | null, raw: string): string | null => {
    if (shares === null)
      return raw === "" ? null : "Enter a number of pool shares, up to 6 decimals.";
    if (held === null) return "Reading your pool shares…";
    if (shares > held) return `You hold ${formatShares(held)} pool shares.`;
    return null;
  };

  const out =
    f && instantShares !== null
      ? previewInstant(instantShares, f.navInstant, f.supply, f.exitFeeBps)
      : null;
  const room = f ? instantRoom(f.freeCash, f.queueEstimate) : null;
  const queuedValue =
    f && queuedShares !== null
      ? previewInstant(queuedShares, f.navInstant, f.supply, 0).gross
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
                    label: `Exit fee, ${f ? bpsToPct(f.exitFeeBps) : ""}`,
                    value: formatUsdg(out.fee),
                  },
                  { label: "You receive, estimate", value: formatUsdg(out.net) },
                  {
                    label: `At least, ${bpsToPct(SLIP)} below; less is refused`,
                    value: formatUsdg(minOut(out.net, SLIP)),
                  },
                ]
              : []
          }
          note={
            <>
              {out && room !== null && out.net > room && (
                <p className="live-warn" role="note">
                  Free cash after queued withdrawals is {formatUsdg(room)}, so the pool would refuse
                  this now. A queued withdrawal has no exit fee.
                </p>
              )}
              <p className="live-note">{poolCopy.smallHolding(f?.minRequest ?? null)}</p>
            </>
          }
          blocked={geoBlockedText(geo, "withdrawInstant")}
          reason={reasonFor(instantShares, instantRaw)}
          action="Withdraw now"
          busy={instant.busy}
          disabled={instantShares === null}
          outcome={instant.outcome}
          onSubmit={() => {
            if (instantShares === null) return;
            void instant.run("Withdraw now", async (d, onStep) => {
              await withdrawInstant(d, instantShares, out?.net ?? null, SLIP, onStep);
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
              {poolCopy.QUEUE_RULE} {minimumsText(pool, f)}
            </p>
          }
          blocked={geoBlockedText(geo, "requestWithdraw")}
          reason={
            reasonFor(queuedShares, queuedRaw) ??
            (queuedShares === null ? null : requestRefusal(queuedShares, f))
          }
          action="Request withdrawal"
          busy={queued.busy}
          disabled={queuedShares === null}
          outcome={queued.outcome}
          onSubmit={() => {
            if (queuedShares === null) return;
            void queued.run("Request withdrawal", async (d, onStep) => {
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
        A queued payout whose USDC transfer was refused. Collect sends it to this account; if the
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
              void act.run("Collect owed payout", async (d, onStep) => {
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

/** The account's own result, as it is: value now, plus what is queued and was paid out, less what was deposited. */
function OwnResult({ lp }: { lp: Account["lp"] }) {
  if (lp.result === null)
    return (
      <p className="live-note">
        {lp.transferred
          ? "Pool shares came to or left this account by a transfer, so its result cannot be worked out."
          : "The result of this account could not be read."}
      </p>
    );
  const result = BigInt(lp.result);
  return (
    <ul className="live-change-list">
      <li>
        <span>
          Your result so far:{" "}
          <b className={result < 0n ? "live-negative" : undefined}>{signedUsdg(result)}</b>
        </span>
        <small>
          What your shares are worth now, plus what is queued and what was paid out, less what you
          deposited. Before the exit fee.
        </small>
      </li>
    </ul>
  );
}

function Position({
  account,
  held,
  figures: f,
}: {
  account: Account | null;
  held: bigint;
  figures: ExitFigures | null;
}) {
  const lp = account?.lp;
  // Unprocessed requests only (M5a accounts.get); paid ones leave the list.
  const requests = account?.queuedRequests ?? [];
  const exit = f ? previewInstant(held, f.navInstant, f.supply, f.exitFeeBps) : null;
  const rows: Figure[] = [["Pool shares", formatShares(held)]];
  if (f && f.supply > 0n) rows.push(["Share of the pool", bpsToPct((held * 10_000n) / f.supply)]);
  if (exit) rows.push(["An instant withdrawal of all pays now", formatUsdg(exit.net)]);
  if (lp) {
    rows.push(["Deposited", formatUsdg(BigInt(lp.deposited))]);
    rows.push(["Paid out", formatUsdg(BigInt(lp.withdrawn))]);
    if (requests.length > 0) rows.push(["Queued, worth now", formatUsdg(BigInt(lp.queuedValue))]);
  }
  return (
    <Panel title="Your pool shares">
      <Figures rows={rows} />
      {lp && <OwnResult lp={lp} />}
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
  settled,
  owed,
  pool,
  figures,
  reload,
}: {
  account: Account | null;
  held: bigint;
  /** False while `held` may be from before the account's own last transaction. */
  settled: boolean;
  owed: bigint;
  pool: PoolData | null;
  figures: ExitFigures | null;
  reload(): void;
}) {
  return (
    <div className="live-page-grid live-pool-holder">
      <div className="live-col">
        <Position account={account} held={held} figures={figures} />
        {held > 0n && <p className="live-risk">{poolCopy.EXITS_SHIFT_RISK}</p>}
      </div>
      <div className="live-col live-actions">
        {owed > 0n && <Owed owed={owed} reload={reload} />}
        {held > 0n && (
          <Withdraw pool={pool} figures={figures} held={settled ? held : null} reload={reload} />
        )}
      </div>
    </div>
  );
}

export default function Pool(_props: { route: string }) {
  const { api, reader, contracts, contractsError, wallet, reorgEpoch } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  const pool = useApi(async () => (await api.pool()).data, [api, reorgEpoch], {
    refreshMs: REFRESH_MS,
  });
  useStreamChannel("pool", (m) => {
    if (m.type === "pool") pool.reload();
  });
  // Account details from the API; refreshed so a failed or slow read recovers.
  const acct = useAccountRead((a, who) => a.account(who), REFRESH_MS);
  // Money never waits on the API: the cap, the freeze, the own shares and what an exit pays are read on the chain, and
  // again until they show the user's own transactions.
  const chain = useSettled(
    async () =>
      contracts
        ? await datedPoolState(reader, contracts, account)
        : { value: null, block: Number.POSITIVE_INFINITY },
    [reader, contracts, account, reorgEpoch],
    { refreshMs: CHAIN_MS },
  );
  const reloadAll = () => {
    pool.reload();
    acct.reload();
    chain.reload();
  };
  const p = pool.data;
  const state = chain.data;
  const figures = exitFigures(state, p);
  const held = heldShares(acct.data?.lp.balance, account ? state?.shares : null);
  const owed = state?.owed ?? 0n;
  const queued = (acct.data?.queuedRequests.length ?? 0) > 0;
  // Pool shares are read on chain and from the API; only when both fail is it unknown whether there are any.
  const unread = account !== null && held === null && !!acct.error && !!chain.error;

  return (
    <Page
      title="House pool"
      intro={`Every market gets its budget from one pool of USDC. ${poolCopy.POOL_FUNDING}`}
    >
      {unread && (
        <p className="live-warn live-page-warn">
          Your pool shares could not be read. Try again soon.
        </p>
      )}
      {account && (owed > 0n || queued || (held !== null && held > 0n)) && (
        <Holder
          account={acct.data}
          held={held ?? 0n}
          settled={chain.settled}
          owed={owed}
          pool={p}
          figures={figures}
          reload={reloadAll}
        />
      )}
      <div className="live-pool-deposit">
        <Deposit
          state={state}
          failed={!!chain.error || contractsError}
          pool={p}
          reload={reloadAll}
        />
      </div>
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
