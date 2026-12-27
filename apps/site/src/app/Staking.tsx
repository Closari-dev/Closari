import { clsrStakingAbi } from "@closari/core";
import { useState } from "react";
import { type Address, erc20Abi } from "viem";
import { ApiError, errorText } from "../live/api/client.ts";
import type { KeyCreated } from "../live/api/types.ts";
import { flowErrorText } from "../live/desk.ts";
import {
  bpsToPct,
  CLSR_DECIMALS,
  etDateTime,
  formatClsr,
  parseClsr,
  plainUnits,
} from "../live/format.ts";
import { geoBlockedText, requireAllowed } from "../live/geo.ts";
import {
  apiKeyHash,
  restakeWarning,
  STAKING_CLOSED,
  stakedText,
  TIER_DISCOUNT_BPS,
  TIERS_UNSET,
  tierOf,
  tiersUnset,
  unstakedText,
  unstakeWarning,
  WARMUP_SECONDS,
  warmupEnd,
} from "../live/staking.ts";
import { signApiKeyLink, stake, unstake } from "../live/tx/flows.ts";
import AmountForm, { OutcomeLine, useAction } from "./AmountForm.tsx";
import { useLive } from "./context.ts";
import { useApi, useBlockTime } from "./hooks.ts";
import NetworkGuard from "./NetworkGuard.tsx";
import { ConnectPrompt, Empty, type Figure, Figures, Page, Panel } from "./PageParts.tsx";

const REFRESH_MS = 15_000;
const COPY =
  "Staked $CLSR gives a discount on the base fee only. It is never a share of fees, revenue or pool assets. Stake counts after a 7-day warm-up. Unstaking is instant while the CLSR token allows transfers, and takes the warming stake first.";

type Mine = {
  balance: bigint;
  allowance: bigint;
  mature: bigint;
  pending: bigint;
  since: number;
  discountBps: number;
};
type Reads = { tiers: readonly bigint[]; mine: Mine | null };

/** B29: everything on this page comes from the chain through the configured RPC. */
function useStakingReads(account: Address | null) {
  const { reader, contracts, reorgEpoch } = useLive();
  return useApi<Reads | null>(
    async () => {
      if (!contracts?.clsr) return null;
      const { clsr, staking } = contracts;
      const tiers = await reader.readContract({
        address: staking,
        abi: clsrStakingAbi,
        functionName: "tiers",
      });
      if (!account) return { tiers, mine: null };
      const [balance, allowance, mature, pending, discountBps] = await Promise.all([
        reader.readContract({
          address: clsr,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [account],
        }),
        reader.readContract({
          address: clsr,
          abi: erc20Abi,
          functionName: "allowance",
          args: [account, staking],
        }),
        reader.readContract({
          address: staking,
          abi: clsrStakingAbi,
          functionName: "matureOf",
          args: [account],
        }),
        reader.readContract({
          address: staking,
          abi: clsrStakingAbi,
          functionName: "pendingOf",
          args: [account],
        }),
        reader.readContract({
          address: staking,
          abi: clsrStakingAbi,
          functionName: "discountBps",
          args: [account],
        }),
      ]);
      return {
        tiers,
        mine: {
          balance,
          allowance,
          mature,
          pending: pending[0],
          since: Number(pending[1]),
          discountBps: Number(discountBps),
        },
      };
    },
    [reader, contracts, account, reorgEpoch],
    { refreshMs: REFRESH_MS },
  );
}

function Tiers({ tiers, mature }: { tiers: readonly bigint[]; mature: bigint | null }) {
  if (tiersUnset(tiers)) return <Empty>{TIERS_UNSET}</Empty>;
  const tier = mature === null ? null : tierOf(tiers, mature);
  return (
    <div className="table-wrap">
      <table className="live-table">
        <thead>
          <tr>
            <th>Tier</th>
            <th>Mature stake from</th>
            <th>Discount</th>
          </tr>
        </thead>
        <tbody>
          {tiers.map((t, i) => (
            <tr key={TIER_DISCOUNT_BPS[i]} aria-current={tier === i + 1 ? "true" : undefined}>
              <td>
                Tier {i + 1}
                {tier === i + 1 ? " · yours" : ""}
              </td>
              <td>{formatClsr(t)}</td>
              <td>{bpsToPct(TIER_DISCOUNT_BPS[i] ?? 0, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function stakeFigures(m: Mine, tiers: readonly bigint[]): Figure[] {
  const end = warmupEnd(m.pending, m.since);
  const tier = tierOf(tiers, m.mature);
  return [
    ["CLSR in your wallet", formatClsr(m.balance)],
    ["Mature stake", formatClsr(m.mature)],
    ["Warming up", formatClsr(m.pending)],
    ["Warm-up ends", end === null ? "—" : etDateTime(end)],
    ["Base-fee discount", bpsToPct(m.discountBps, 0)],
    ["Tier", tier === null ? TIERS_UNSET : tier === 0 ? "No tier yet" : `Tier ${tier} of 3`],
  ];
}

function StakeForm({ mine, reload }: { mine: Mine | null; reload(): void }) {
  const { geo } = useLive();
  const blockTs = useBlockTime();
  const [raw, setRaw] = useState("");
  const act = useAction(reload);
  const amount = parseClsr(raw);

  let reason: string | null = null;
  if (!mine) reason = "Reading your stake from the network…";
  else if (amount === null && raw !== "") reason = "Enter an amount of CLSR.";
  else if (amount !== null && amount > mine.balance)
    reason = `Your wallet holds ${formatClsr(mine.balance)}.`;

  const warn = mine ? restakeWarning(mine.pending) : null;
  return (
    <Panel title="Stake">
      <AmountForm
        id="stake-amount"
        label="CLSR to stake"
        unit="CLSR"
        value={raw}
        onChange={(v) => {
          setRaw(v);
          act.clear();
        }}
        fill={
          mine && mine.balance > 0n
            ? { label: "All", value: plainUnits(mine.balance, CLSR_DECIMALS) }
            : null
        }
        preview={
          amount !== null && mine
            ? [
                {
                  label: "Counts from, about",
                  value: blockTs === null ? "—" : etDateTime(blockTs + WARMUP_SECONDS),
                },
                {
                  label: "Approval first",
                  value: mine.allowance >= amount ? "Not needed" : `Exactly ${formatClsr(amount)}`,
                },
              ]
            : []
        }
        note={warn && <p className="live-warn">{warn}</p>}
        blocked={geoBlockedText(geo, "stake")}
        reason={reason}
        action="Stake"
        busy={act.busy}
        disabled={amount === null}
        outcome={act.outcome}
        onSubmit={() => {
          if (amount === null) return;
          void act.run("Stake", async (d, onStep) => {
            requireAllowed(geo, "stake");
            const credited = await stake(d, amount, onStep);
            setRaw("");
            return stakedText(credited);
          });
        }}
      />
    </Panel>
  );
}

function UnstakeForm({ mine, reload }: { mine: Mine | null; reload(): void }) {
  const { geo } = useLive();
  const blocked = geoBlockedText(geo, "unstake");
  const [raw, setRaw] = useState("");
  const act = useAction(reload);
  const amount = parseClsr(raw);
  const total = mine ? mine.mature + mine.pending : null;

  let reason: string | null = null;
  if (!mine || total === null) reason = "Reading your stake from the network…";
  else if (amount === null && raw !== "") reason = "Enter an amount of CLSR.";
  else if (amount !== null && amount > total) reason = `You have ${formatClsr(total)} staked.`;

  const warn = mine && amount !== null ? unstakeWarning(amount, mine.pending) : null;
  return (
    <Panel title="Unstake">
      <AmountForm
        id="unstake-amount"
        label="CLSR to unstake"
        unit="CLSR"
        value={raw}
        onChange={(v) => {
          setRaw(v);
          act.clear();
        }}
        fill={
          total !== null && total > 0n
            ? { label: "All", value: plainUnits(total, CLSR_DECIMALS) }
            : null
        }
        preview={[]}
        note={
          <>
            {warn && (
              <p className="live-warn" role="note">
                {warn}
              </p>
            )}
            {blocked === null && (
              <p className="live-note">Unstaking stays available when new stakes are paused.</p>
            )}
          </>
        }
        blocked={blocked}
        reason={reason}
        action="Unstake"
        busy={act.busy}
        disabled={amount === null}
        outcome={act.outcome}
        onSubmit={() => {
          if (amount === null) return;
          void act.run("Unstake", async (d, onStep) => {
            await unstake(d, amount, onStep);
            setRaw("");
            return unstakedText(amount);
          });
        }}
      />
    </Panel>
  );
}

function linkError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "STAKE_LINK_INVALID") return "The API did not accept the link signature.";
    if (e.code === "API_KEY_INVALID") return "The API did not accept this key. Create a new one.";
    return errorText(e);
  }
  return flowErrorText(e);
}

/** B30: the key lives in this component's state only; it is never stored by the site. */
function ApiKeys() {
  const { api, cfg } = useLive();
  const [key, setKey] = useState<KeyCreated | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const link = useAction(undefined, linkError);

  async function create() {
    if (creating) return;
    setCreating(true);
    setCreateError(null);
    setCopied(null);
    link.clear();
    try {
      setKey((await api.createKey()).data);
    } catch (e) {
      setCreateError(errorText(e));
    } finally {
      setCreating(false);
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("Copied.");
    } catch {
      setCopied("Copying failed. Select the key and copy it.");
    }
  }

  return (
    <Panel title="API access">
      <p className="live-note">
        Your API rate tier follows your mature stake. Create a key, then link it to this account by
        signing a message in your wallet; the signature costs no gas.
      </p>
      <button type="button" className="bracket" disabled={creating} onClick={() => void create()}>
        <span>{creating ? "Creating…" : key ? "Create another key" : "Create a key"}</span>
      </button>
      {createError && (
        <p className="live-error" role="status">
          {createError}
        </p>
      )}
      {key && (
        <div className="live-key">
          <p className="ticket-label">Your new API key</p>
          <div className="live-key-row">
            <code className="live-mono">{key.key}</code>
            <button type="button" className="bracket" onClick={() => void copy(key.key)}>
              <span>Copy</span>
            </button>
          </div>
          <p className="live-warn" role="note">
            Store it now. It is not shown again.
          </p>
          {copied && (
            <p className="live-note" role="status">
              {copied}
            </p>
          )}
          <NetworkGuard>
            <button
              type="button"
              className="ticket-cta"
              disabled={link.busy}
              onClick={() =>
                void link.run("Link the API key", async (d, onStep) => {
                  const keyHash = await apiKeyHash(key.key);
                  const block = await d.reader.getBlock({ blockTag: "latest" });
                  const issuedAt = Number(block.timestamp);
                  const signature = await signApiKeyLink(
                    { wallet: d.wallet, account: d.account, gate: d.gate, chainId: cfg.chainId },
                    keyHash,
                    issuedAt,
                    onStep,
                  );
                  const res = await d.api.linkKey(key.key, {
                    account: d.account,
                    issuedAt,
                    signature,
                  });
                  return `Linked to ${res.data.account} until ${etDateTime(res.data.expiresAt)}.`;
                })
              }
            >
              <span>{link.busy ? "Waiting for the wallet…" : "Link this key to my account"}</span>
            </button>
          </NetworkGuard>
          <OutcomeLine outcome={link.outcome} />
        </div>
      )}
    </Panel>
  );
}

/** The factory's staking address has no contract: nothing to read and nothing to send. */
function StakingClosed() {
  return (
    <Page title="Staking" intro={STAKING_CLOSED}>
      <Panel title="Before it opens">
        <div className="live-prose">
          <p>
            The staking contract is not on the chain, so no fee discount and no access tier applies
            now. You need no $CLSR to buy, sell, claim or use the pool.
          </p>
          <p>
            $CLSR is a utility token for access and fee discounts only. It is never a claim on fees,
            revenue or pool assets. Once staking is open, reload this page to use it.
          </p>
        </div>
      </Panel>
    </Page>
  );
}

export default function Staking(_props: { route: string }) {
  const { contracts } = useLive();
  return contracts?.clsr === null ? <StakingClosed /> : <StakingOpen />;
}

function StakingOpen() {
  const { wallet, contractsError } = useLive();
  const account = wallet.status === "connected" ? wallet.account : null;
  const reads = useStakingReads(account);
  const r = reads.data;
  const mine = r?.mine ?? null;

  return (
    <Page title="Staking" intro={COPY}>
      <div className="live-page-grid">
        <div className="live-col">
          <Panel title="Your stake">
            {!account ? (
              <ConnectPrompt />
            ) : mine && r ? (
              <Figures rows={stakeFigures(mine, r.tiers)} />
            ) : (
              <Empty>
                {contractsError || reads.error
                  ? "Your stake could not be read from the network."
                  : "Loading…"}
              </Empty>
            )}
          </Panel>
          <Panel title="Discount tiers">
            {r ? (
              <Tiers tiers={r.tiers} mature={mine?.mature ?? null} />
            ) : (
              <Empty>
                {contractsError || reads.error
                  ? "The tiers could not be read from the network."
                  : "Loading…"}
              </Empty>
            )}
            <p className="live-note">
              Tiers count mature stake only. The discount applies to the base fee, not to the extra
              fee in the last 30 minutes of trading.
            </p>
          </Panel>
          <ApiKeys />
        </div>
        <div className="live-col live-actions">
          <StakeForm mine={mine} reload={reads.reload} />
          <UnstakeForm mine={mine} reload={reads.reload} />
        </div>
      </div>
    </Page>
  );
}
