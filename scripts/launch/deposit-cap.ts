// Who can put money into the pool. The treasury always can. Anybody else can while the pool, with the new money, is worth
// `depositCap` at most; 0 is closed, and the pool is deployed closed. The timelock sets the cap, and the guardian can close.
//
// More money in the pool changes nothing else: the budgets stay what the manifest says until the owner changes them.
import { housePoolAbi, timelock } from "@closari/core";
import { type Address, decodeFunctionData, type Hex, isAddressEqual } from "viem";
import { DEAD_SHARES, usdg } from "./pool.ts";

/** The pool as far as it says whose money it is. */
export type Stakes = {
  supply: bigint;
  /** The treasury's shares. */
  shares: bigint;
  navInstant: bigint;
  navDeposit: bigint;
  cap: bigint;
};
/**
 * What the pool would pay for the team's shares and for all others now, before the exit fee. The dead shares count as the
 * team's: they came out of its opening deposit.
 */
export function stakesOf({
  supply,
  shares,
  navInstant,
}: Pick<Stakes, "supply" | "shares" | "navInstant">): { team: bigint; others: bigint } {
  if (supply === 0n) return { team: 0n, others: 0n };
  const own = shares + DEAD_SHARES;
  const team = own >= supply ? navInstant : (navInstant * own) / supply;
  return { team, others: navInstant - team };
}

/** A proposal that sets the cap and that somebody can still execute. */
export type CapProposal = { id: Hex; cap: bigint; ready: bigint };
/** The cap that a proposal sets; null when it sets none. */
export function capIn(executionData: Hex, pool: Address): bigint | null {
  for (const { to, data } of timelock.callsOf(executionData) ?? []) {
    if (!isAddressEqual(to, pool)) continue;
    try {
      const { functionName, args } = decodeFunctionData({ abi: housePoolAbi, data });
      if (functionName === "setDepositCap") return args[0];
    } catch {}
  }
  return null;
}

const time = (ts: bigint) => new Date(Number(ts) * 1_000).toISOString().replace(".000Z", "Z");
/** The command that opens deposits as far as the manifest says. */
export const openingCommand = (cap: bigint): string =>
  `bun run launch:batch --deposit-cap ${cap / 1_000_000n}`;

/**
 * Whose money it is and who can add to it, for a person. `needed` is what the pool has to hold. `waiting` are the proposals
 * that set the cap, or null when they could not be read: "closed" is never said while one waits, or while nobody knows.
 */
export function depositLines(
  pool: Stakes,
  needed: bigint,
  waiting: readonly CapProposal[] | null,
): string[] {
  const { cap, navDeposit } = pool;
  const { team, others } = stakesOf(pool);
  const room = cap > navDeposit ? cap - navDeposit : 0n;
  const now =
    cap === 0n
      ? "are closed for everybody but the treasury"
      : `are open for everybody up to ${usdg(cap)} in all: ${room > 0n ? `there is room for ${usdg(room)}` : "the pool is FULL"}`;
  const money =
    others > 0n
      ? [
          `whose money     ${usdg(team)} are the team's and ${usdg(others)} belong to others, who can take them out at any time`,
          ...(team < needed
            ? [
                `NOTICE: if the others take theirs out, the pool holds less than the ${usdg(needed)} that it needs: have a top-up of ${usdg(needed - team)} ready`,
              ]
            : []),
        ]
      : [];
  if (waiting === null)
    return [
      ...money,
      `deposits        by the setting in force they ${now}. WHETHER A PROPOSAL WAITS THAT CHANGES THIS COULD NOT BE READ`,
    ];
  if (waiting.length === 0) return [...money, `deposits        ${now}`];
  return [
    ...money,
    `deposits        by the setting in force they ${now}. THIS CAN CHANGE:`,
    ...waiting.map(
      ({ id, cap: next, ready }) =>
        `                proposal ${id} ${next === 0n ? "closes them" : `opens them up to ${usdg(next)}`}, and anybody can execute it from ${time(ready)} on. To stop it: bun run launch:batch --cancel ${id}`,
    ),
  ];
}

/** The cap against the manifest's. Closed is right until the owner opens it, and after the guardian has closed it. */
export function capProblem(cap: bigint, wanted: bigint): string | null {
  return cap === wanted || cap === 0n
    ? null
    : `the pool takes deposits of everybody up to ${usdg(cap)}, and the manifest says ${wanted === 0n ? "that it takes none" : usdg(wanted)}`;
}
export const closedNotice = (cap: bigint, wanted: bigint): string[] =>
  cap === 0n && wanted > 0n
    ? [
        `NOTICE: deposits are closed, and the manifest opens them up to ${usdg(wanted)}: ${openingCommand(wanted)}`,
      ]
    : [];
