// The deposit into the house pool: the state the chain gives, what has to be read before, the tick, and the form.
import { poolCopy } from "@closari/core";
import { useState } from "react";
import type { Pool } from "../live/api/types.ts";
import {
  bpsToPct,
  etTime,
  formatShares,
  formatUsdg,
  parseUsdg,
  plainUnits,
} from "../live/format.ts";
import { geoBlockedText, requireAllowed } from "../live/geo.ts";
import { previewInstant } from "../live/lp.ts";
import {
  depositRefusal,
  depositState,
  depositStateText,
  type ExitFigures,
  leastDeposit,
  type PoolState,
  sharesFor,
} from "../live/pool-state.ts";
import { deposit } from "../live/tx/flows.ts";
import { SLIPPAGE_DEFAULT_BPS } from "../live/tx/order.ts";
import AmountForm, { useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { Panel } from "./PageParts.tsx";

const SLIP = SLIPPAGE_DEFAULT_BPS;

export const minimumsText = (pool: Pool | null, f: ExitFigures | null): string =>
  poolCopy.minimumsText(leastDeposit(pool), f?.minRequest ?? null, f?.exitFeeBps ?? null);

/** Everything a depositor has to have read. The words are core's, the same on every surface: none is left out here. */
function Disclosure({
  pool,
  state,
  accepted,
  onAccept,
}: {
  pool: Pool | null;
  state: PoolState | null;
  accepted: boolean;
  onAccept(v: boolean): void;
}) {
  const d = poolCopy.poolDisclosure({
    dayBudget: pool?.deposits.dayBudget ?? null,
    maxReservedBps: state?.maxReservedBps ?? pool?.limits.maxReservedBps ?? null,
    delaySeconds: pool?.timelock.minDelaySeconds ?? null,
  });
  return (
    <div className="live-risk live-disclosure">
      <h3>Read this before you deposit</h3>
      <ul>
        {d.points.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
      <label>
        <input type="checkbox" checked={accepted} onChange={(e) => onAccept(e.target.checked)} />
        <span>{d.accept}</span>
      </label>
    </div>
  );
}

export default function Deposit({
  state,
  failed,
  pool,
  reload,
}: {
  /** Read on the chain; null until then. */
  state: PoolState | null;
  /** The chain could not be read. */
  failed: boolean;
  /** The API's answer: for the text only. */
  pool: Pool | null;
  reload(): void;
}) {
  const { geo, wallet } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  const [raw, setRaw] = useState("");
  const [accepted, setAccepted] = useState(false);
  const act = useAction(reload);
  const assets = parseUsdg(raw);
  const least = leastDeposit(pool);
  const now = state ? depositState(state, account) : null;

  // The region first, then what the pool itself refuses.
  const blocked =
    geoBlockedText(geo, "deposit") ??
    (now
      ? depositStateText(now)
      : failed
        ? "The pool could not be read from the network, so deposits are off for now."
        : "Reading the pool…");

  const open = now?.kind === "open" ? now : null;
  const shares = state && open && assets !== null ? sharesFor(assets, state) : null;
  let reason: string | null = null;
  if (assets === null && raw !== "") reason = "Enter an amount of USDG, up to 6 decimals.";
  else if (state && assets !== null) reason = depositRefusal(state, account, assets, least);

  const most =
    state && open && account
      ? open.room !== null && open.room < state.usdg
        ? open.room
        : state.usdg
      : 0n;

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
        fill={most > 0n ? { label: "Max", value: plainUnits(most, 6) } : null}
        preview={
          state && shares !== null && assets !== null && reason === null
            ? [
                { label: "Pool shares, estimate", value: formatShares(shares) },
                {
                  label: `If you left at once, after the ${bpsToPct(state.exitFeeBps)} exit fee`,
                  value: formatUsdg(
                    previewInstant(
                      shares,
                      state.navInstant + assets,
                      state.supply + shares,
                      state.exitFeeBps,
                    ).net,
                  ),
                },
                { label: "Approval, if needed", value: `Exactly ${formatUsdg(assets)}` },
              ]
            : []
        }
        note={
          <>
            {open?.room != null && state?.cap != null && (
              <p className="live-note">
                Room for deposits now: {formatUsdg(open.room)}. The cap is {formatUsdg(state.cap)}{" "}
                for the whole pool, the team's money included.
              </p>
            )}
            <p className="live-note">
              {minimumsText(pool, state)}
              {open?.pausesAt != null &&
                ` Deposits pause from ${etTime(open.pausesAt)} until the day's traded markets are settled.`}
            </p>
            <Disclosure pool={pool} state={state} accepted={accepted} onAccept={setAccepted} />
          </>
        }
        blocked={blocked}
        reason={reason}
        action={accepted ? "Deposit" : "Tick the box to deposit"}
        busy={act.busy}
        disabled={assets === null || !accepted}
        outcome={act.outcome}
        onSubmit={() => {
          if (assets === null) return;
          void act.run(async (d, onStep) => {
            requireAllowed(geo, "deposit");
            await deposit(d, { assets, least, slippageBps: SLIP, accepted }, onStep);
            setRaw("");
            return `Deposited ${formatUsdg(assets)}.`;
          });
        }}
      />
    </Panel>
  );
}
