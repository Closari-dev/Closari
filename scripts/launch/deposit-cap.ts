// Who can put money into the pool. The treasury always can. Anybody else can while the pool, with the new money, is worth
// `depositCap` at most; 0 is closed, and the pool is deployed closed. The timelock sets the cap, and the guardian can close.
//
// More money in the pool changes nothing else: the budgets stay what the manifest says until the owner changes them.
import { housePoolAbi, poolCopy, timelock } from "@closari/core";
import { type Address, decodeFunctionData, type Hex, isAddressEqual } from "viem";
import { CHAIN_ID } from "./chain.ts";
import { DEAD_SHARES, usdc } from "./pool.ts";

export type Get = (url: string) => Promise<Response>;
export const GET: Get = (url) =>
  fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "manual" });
/** On the shared host the API is a folder of the site. */
export const apiOf = ({ site, api }: { site: string; api: string }): string =>
  `https://${api}${api === site ? "/api" : ""}/v1`;
/**
 * Do the services tell a depositor the risks, in this commit's words, before the pool opens? The site takes them from the same
 * place. The contract knows neither the risks nor countries. Null when they do.
 */
export async function disclosureProblem(
  domains: { site: string; api: string },
  depositor: Address,
  get: Get = GET,
): Promise<string | null> {
  const url = `${apiOf(domains)}/pool`;
  try {
    const response = await get(url);
    if (response.status !== 200) return `${url} answers ${response.status}`;
    const { data, meta } = (await response.json()) as {
      data: { funding?: { depositor?: Address }; disclosure?: { version?: unknown } };
      meta: { chainId?: unknown };
    };
    if (meta.chainId !== CHAIN_ID) return `${url} serves another chain than ${CHAIN_ID}`;
    const theirs = data.funding?.depositor;
    if (!theirs || !isAddressEqual(theirs, depositor)) return `${url} watches other contracts`;
    return data.disclosure?.version === poolCopy.DISCLOSURE_VERSION
      ? null
      : `${url} does not have the risks for depositors as this commit has them (${poolCopy.DISCLOSURE_VERSION})`;
  } catch {
    return `${url} does not answer as it should`;
  }
}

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

/**
 * Whether the team's opening amount is in the pool: its test deposit alone is not. A thousandth may be missing, for what the
 * test withdrawal and the rounding of shares take.
 */
export const openingIsIn = (
  pool: Pick<Stakes, "supply" | "shares" | "navInstant">,
  opening: bigint,
): boolean => stakesOf(pool).team * 1_000n >= opening * 999n;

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
      : `are open for everybody up to ${usdc(cap)} in all: ${room > 0n ? `there is room for ${usdc(room)}` : "the pool is FULL"}`;
  const money =
    others > 0n
      ? [
          `whose money     ${usdc(team)} are the team's and ${usdc(others)} belong to others, who can take them out at any time`,
          ...(team < needed
            ? [
                `NOTICE: if the others take theirs out, the pool holds less than the ${usdc(needed)} that it needs: have a top-up of ${usdc(needed - team)} ready`,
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
        `                proposal ${id} ${next === 0n ? "closes them" : `opens them up to ${usdc(next)}`}, and anybody can execute it from ${time(ready)} on. To stop it: bun run launch:batch --cancel ${id}`,
    ),
  ];
}

/** The cap against the manifest's. Closed is right until the owner opens it, and after the guardian has closed it. */
export function capProblem(cap: bigint, wanted: bigint): string | null {
  return cap === wanted || cap === 0n
    ? null
    : `the pool takes deposits of everybody up to ${usdc(cap)}, and the manifest says ${wanted === 0n ? "that it takes none" : usdc(wanted)}`;
}
export const closedNotice = (cap: bigint, wanted: bigint): string[] =>
  cap === 0n && wanted > 0n
    ? [
        `NOTICE: deposits are closed, and the manifest opens them up to ${usdc(wanted)}: ${openingCommand(wanted)}`,
      ]
    : [];
