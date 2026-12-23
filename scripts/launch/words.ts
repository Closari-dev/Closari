// What a multisig's transaction does, in words. launch:batch prints them when it writes a file, and launch:read prints the
// same ones on a signer's own computer, from the file alone: the signer compares the two texts and the Safe's address.
import {
  calendar,
  clsrStakingAbi,
  feeRouterAbi,
  housePoolAbi,
  iUSDGAbi,
  marketFactoryAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
} from "viem";
import { PINNED } from "./input.ts";
import { amount, usdg } from "./pool.ts";
import type { Addresses } from "./predict.ts";

export type Transaction = { to: Address; data: Hex };
/** `addresses` is null before the deploy. `stocks` names each stock token and its feed. */
export type Known = {
  addresses: Addresses | null;
  stocks: Readonly<Record<string, { token: Address; clFeed: Address }>>;
};

export { amount, usdg };

const TWO_WORDS = [{ type: "bytes32" }, { type: "bytes32" }] as const;
/** The name that the timelock gives a proposal. */
export const proposalId = (mode: Hex, executionData: Hex): Hex =>
  keccak256(encodeAbiParameters(TWO_WORDS, [mode, keccak256(executionData)]));

const NAMES: [keyof Addresses, string][] = [
  ["pool", "the pool"],
  ["router", "the fee router"],
  ["factory", "the market factory"],
  ["timelock", "the timelock"],
  ["calendar", "the calendar"],
  ["allowList", "the list of stocks"],
  ["oracle", "the settlement oracle"],
  ["staking", "the staking contract"],
];

/** The interface of the contract at `to`; null for one that is not ours and not USDG. */
export function abiOf(to: Address, a: Addresses | null): Abi | null {
  const ours: [keyof Addresses, Abi][] = [
    ["pool", housePoolAbi],
    ["router", feeRouterAbi],
    ["factory", marketFactoryAbi],
    ["timelock", timelock.timelockAbi],
    ["staking", clsrStakingAbi],
  ];
  if (isAddressEqual(to, PINNED.usdg.address)) return iUSDGAbi;
  return ours.find(([key]) => a !== null && isAddressEqual(to, a[key]))?.[1] ?? null;
}

/** One transaction of `safe`: a sentence, and below it one for each call that a proposal holds. */
function describe({ to, data }: Transaction, safe: Address, known: Known): string[] {
  const { addresses: a, stocks } = known;
  const nameOf = (account: Address): string => {
    if (isAddressEqual(account, safe)) return `this Safe (${getAddress(account)})`;
    const name = a && NAMES.find(([key]) => isAddressEqual(account, a[key]))?.[1];
    return `${name ?? "ANOTHER ACCOUNT"} (${getAddress(account)})`;
  };
  const tickerOf = (token: Address) =>
    Object.entries(stocks).find(([, s]) => isAddressEqual(s.token, token))?.[0] ??
    `THE UNKNOWN TOKEN ${token}`;
  const assets = new Map(
    Object.entries(stocks).map(([ticker, s]) => [s.token, { ticker, feed: s.clFeed }]),
  );
  const inWords = (call: timelock.TimelockCall): string =>
    a
      ? timelock.inWords(call, { ...a, assets })
      : `AN UNKNOWN CALL to ${getAddress(call.to)}, function ${call.data.slice(0, 10)}.`;

  if (isAddressEqual(to, safe) && data === "0x")
    return ["0 ETH go from this Safe to itself: nothing changes."];
  const abi = abiOf(to, a);
  const otherwise = [inWords({ to, value: 0n, data })];
  if (!abi) return otherwise;
  let call: { functionName: string; args?: readonly unknown[] };
  try {
    call = decodeFunctionData({ abi, data });
  } catch {
    return otherwise;
  }
  const args = (call.args ?? []) as never[];
  const [x, y, z] = args as [never, never, never];
  switch (call.functionName) {
    case "approve":
      return [`${capital(nameOf(x))} may take up to ${usdg(y)} from this Safe.`];
    case "transfer":
      return [`A PLAIN TRANSFER of ${usdg(y)} to ${nameOf(x)}. A contract does not count it.`];
    case "deposit":
      return [`${usdg(x)} go into the pool. At least ${amount(z)} pool shares go to ${nameOf(y)}.`];
    case "withdrawInstant":
      return [`${amount(x)} pool shares are given back. At least ${usdg(z)} go to ${nameOf(y)}.`];
    case "requestWithdraw":
      return [
        `${amount(x)} pool shares go into the queue for withdrawals. Their value will go to ${nameOf(y)}. This cannot be cancelled.`,
      ];
    case "bookTransfer":
      return [
        "USDG that reached the pool by a plain transfer counts as its cash. No shares are made for it.",
      ];
    case "fundBounty":
      return [
        `${usdg(x)} go into the fund that pays the bounties. They cannot be taken out again.`,
      ];
    case "setListingPaused":
      return [
        x
          ? "No new markets are listed. Open ones trade, settle and pay as before."
          : "New markets can be listed again, by anyone.",
      ];
    case "setSkip": {
      const [tokens, days, skip] = args as unknown as [Address[], number[], boolean];
      const lines: { token: Address; days: string[] }[] = [];
      for (const [i, token] of tokens.entries()) {
        const [day, last] = [calendar.isoOf(days[i] as number), lines.at(-1)];
        if (last?.token === token) last.days.push(day);
        else lines.push({ token, days: [day] });
      }
      return lines.map(
        ({ token, days }) =>
          `${tickerOf(token)} ${skip ? "is not listed for" : "can be listed again for"} ${days.join(", ")}.`,
      );
    }
    case "guardianVoid":
      return [
        `Market ${getAddress(x)} becomes void: every share is paid at its average price, and the fees come back. The reason has the hash ${y}.`,
      ];
    case "propose": {
      const [mode, executionData, delay] = args as unknown as [Hex, Hex, bigint];
      const when = delay === 0n ? "at once" : `${timelock.duration(delay)} later`;
      return [
        `Proposal ${proposalId(mode, executionData)}, which anybody can execute ${when}:`,
        ...callsIn(executionData, inWords),
      ];
    }
    case "execute": {
      const [mode, executionData] = args as unknown as [Hex, Hex];
      return [
        `Executes proposal ${proposalId(mode, executionData)}:`,
        ...callsIn(executionData, inWords),
      ];
    }
    case "cancel":
      return [`Proposal ${x} is cancelled: nobody can execute it any more.`];
    default:
      return otherwise;
  }
}
const callsIn = (executionData: Hex, inWords: (call: timelock.TimelockCall) => string): string[] =>
  (timelock.callsOf(executionData)?.map(inWords) ?? ["CALLS THAT CANNOT BE READ"]).map(
    (words) => `   - ${words}`,
  );
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Every transaction of a file, numbered. One that executes the proposal right before it does not repeat its calls. */
export function inWords(
  transactions: readonly Transaction[],
  safe: Address,
  known: Known,
): string[] {
  const lines: string[] = [];
  let before: string[] = [];
  for (const [i, tx] of transactions.entries()) {
    const [head = "", ...below] = describe(tx, safe, known);
    const repeats = below.length > 0 && below.join() === before.join();
    lines.push(`${i + 1}. ${repeats ? head.replace(/:$/, ".") : head}`);
    // A skip of several stocks has a sentence for each.
    if (!repeats) lines.push(...below.map((l) => (l.startsWith("   ") ? l : `   ${l}`)));
    before = below;
  }
  return lines;
}
