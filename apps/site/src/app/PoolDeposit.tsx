// The deposit into the house pool: the state the chain gives, what has to be read before, the tick, and the form.
import { poolCopy } from "@closari/core";
import { useState } from "react";
import type { Pool } from "../live/api/types.ts";
import {
  bpsChange,
  bpsToPct,
  etTime,
  formatShares,
  formatUsdg,
  parseUsdg,
  plainUnits,
  signedUsdg,
} from "../live/format.ts";
import { geoBlockedText, requireAllowed } from "../live/geo.ts";
import { previewInstant } from "../live/lp.ts";
import {
  BEST_TIME,
  confirmEntryText,
  depositRefusal,
  depositState,
  depositStateText,
  type ExitFigures,
  entryOf,
  leastDeposit,
  type PoolState,
} from "../live/pool-state.ts";
import { deposit } from "../live/tx/flows.ts";
import AmountForm, { useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { Panel } from "./PageParts.tsx";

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
    exitFeeCapBps: state?.exitFeeCapBps ?? null,
    reservedCapBps: state?.reservedCapBps ?? null,
    minRequest: state?.minRequest ?? pool?.queue.minRequest ?? null,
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
  // The second yes, to a deposit that costs more than 1% at once: for this amount, down to this worth.
  const [agreed, setAgreed] = useState<{ assets: bigint; worth: bigint } | null>(null);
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
  const entry = state && open && assets !== null && assets > 0n ? entryOf(assets, state) : null;
  let reason: string | null = null;
  if (assets === null && raw !== "") reason = "Enter an amount of USDG, up to 6 decimals.";
  else if (state && assets !== null)
    reason = depositRefusal(state, account, assets, least, pool?.deposits.reopensAfter ?? null);

  const costly = entry?.cost === "confirm" && reason === null ? entry : null;
  const costAccepted =
    costly !== null && agreed !== null && agreed.assets === assets && costly.worth >= agreed.worth;
  const ready = accepted && (costly === null || costAccepted);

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
          state && entry && assets !== null
            ? [
                { label: "Pool shares, estimate", value: formatShares(entry.shares) },
                {
                  label: "Right after the deposit your shares would be worth",
                  value: formatUsdg(entry.worth),
                },
                {
                  label: "Difference to what you deposit",
                  value: `${signedUsdg(entry.worth - assets)} (${bpsChange(Number(((entry.worth - assets) * 10_000n) / assets))})`,
                },
                {
                  label: `An instant withdrawal would then pay, after the ${bpsToPct(state.exitFeeBps)} exit fee`,
                  value: formatUsdg(
                    previewInstant(
                      entry.shares,
                      state.navInstant + assets,
                      state.supply + entry.shares,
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
              {BEST_TIME} {minimumsText(pool, state)}
              {open?.pausesAt != null &&
                ` Deposits pause from ${etTime(open.pausesAt)} until the day's traded markets are settled.`}
            </p>
            <Disclosure pool={pool} state={state} accepted={accepted} onAccept={setAccepted} />
            {costly && assets !== null && (
              <label className="live-warn live-second-yes">
                <input
                  type="checkbox"
                  checked={costAccepted}
                  onChange={(e) =>
                    setAgreed(e.target.checked ? { assets, worth: costly.worth } : null)
                  }
                />
                <span>{confirmEntryText(assets, costly.worth)} Deposit all the same.</span>
              </label>
            )}
          </>
        }
        blocked={blocked}
        reason={reason}
        action={
          ready ? "Deposit" : accepted ? "Confirm the cost to deposit" : "Tick the box to deposit"
        }
        busy={act.busy}
        disabled={entry === null || !ready}
        outcome={act.outcome}
        onSubmit={() => {
          if (assets === null || !entry) return;
          void act.run(async (d, onStep) => {
            requireAllowed(geo, "deposit");
            // What was agreed to, not what a refresh has shown since.
            const shown = costAccepted && agreed ? agreed.worth : entry.worth;
            const input = { assets, least, shown, costAccepted, accepted };
            await deposit(d, input, onStep);
            setRaw("");
            setAgreed(null);
            return `Deposited ${formatUsdg(assets)}.`;
          });
        }}
      />
    </Panel>
  );
}
