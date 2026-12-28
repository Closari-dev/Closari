// What a multisig's transaction does, in words. launch:batch prints them when it writes a file, and launch:read prints the
// same ones on a signer's own computer, from the file alone: the signer compares the two texts and the Safe's address.
import {
  calendar,
  clsrStakingAbi,
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iUSDGAbi,
  marketFactoryAbi,
  stockTokenAllowListAbi,
  stockViewsAbi,
  timelock,
} from "@closari/core";
import {
  type Abi,
  type Address,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  type Hex,
  isAddressEqual,
  keccak256,
  zeroHash,
} from "viem";
import { PINNED } from "./input.ts";
import { amount, usdc } from "./pool.ts";
import type { Addresses } from "./predict.ts";

export type Transaction = { to: Address; data: Hex };
/** `addresses` is null before the deploy. `stocks` names each stock and its feed; `token` is its view, as our contracts have it. */
export type Known = {
  addresses: Addresses | null;
  stocks: Readonly<Record<string, { token: Address; clFeed: Address }>>;
  /** Views that were replaced when Coinbase moved to another registry, by the ticker. Their markets go on. */
  former?: Readonly<Record<string, readonly Address[]>> | undefined;
};
/** The name of a view, or of a former one; null for one that is neither. */
export function stockName(
  token: Address,
  { stocks, former = {} }: Pick<Known, "stocks" | "former">,
) {
  const own = Object.entries(stocks).find(([, s]) => isAddressEqual(s.token, token))?.[0];
  if (own) return own;
  const old = Object.entries(former).find(([, views]) =>
    views.some((view) => isAddressEqual(view, token)),
  );
  return old ? `${old[0]} (former view)` : null;
}

export { amount, usdc };

const TWO_WORDS = [{ type: "bytes32" }, { type: "bytes32" }] as const;
/** The name that the timelock gives a proposal. */
export const proposalId = (mode: Hex, executionData: Hex): Hex =>
  keccak256(encodeAbiParameters(TWO_WORDS, [mode, keccak256(executionData)]));

/** ERC-7821's mode for calls with a second part, which is the proposal that has to be executed before and a salt. */
export const MODE: Hex = "0x0100000000007821000100000000000000000000000000000000000000000000";
/** The calls of a proposal, and its second part. */
export const BATCH = [
  {
    type: "tuple[]",
    components: [
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
  },
  { type: "bytes" },
] as const;
/** The calls of a proposal as the timelock takes them: without ETH, and with no proposal that has to come before. */
export const executionDataOf = (calls: readonly Transaction[], salt: Hex): Hex =>
  encodeAbiParameters(BATCH, [
    calls.map(({ to, data }) => ({ to, value: 0n, data })),
    encodeAbiParameters(TWO_WORDS, [zeroHash, salt]),
  ]);
/** What the sentences of a proposal do not say. With another mode, or one that waits for another, nobody may be able to execute it. */
function hiddenIn(mode: Hex, executionData: Hex): string[] {
  const faults = mode === MODE ? [] : [`The proposal has the mode ${mode}, not ${MODE}.`];
  let isOurs = false;
  try {
    const [calls, opData] = decodeAbiParameters(BATCH, executionData);
    const [before, salt] = decodeAbiParameters(TWO_WORDS, opData);
    if (before !== zeroHash)
      return [...faults, `The proposal can only be executed after the proposal ${before}.`];
    isOurs = executionDataOf(calls, salt) === executionData;
  } catch {}
  if (!isOurs) faults.push("The proposal holds something that no sentence names.");
  return faults;
}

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

/** The interface of the contract at `to`; null for one that is not ours and not USDC. */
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

/**
 * One transaction of `safe`: a sentence, and below it one for each call that a proposal holds. What nobody can judge from here,
 * because no step of launch:batch has it, goes into `faults` as well.
 */
function describe(
  { to, data }: Transaction,
  safe: Address,
  known: Known,
  faults: string[] = [],
): string[] {
  const { addresses: a, stocks } = known;
  const nameOf = (account: Address): string => {
    if (isAddressEqual(account, safe)) return `this Safe (${getAddress(account)})`;
    const name = a && NAMES.find(([key]) => isAddressEqual(account, a[key]))?.[1];
    return `${name ?? "ANOTHER ACCOUNT"} (${getAddress(account)})`;
  };
  const tickerOf = (token: Address) => stockName(token, known) ?? `THE UNKNOWN TOKEN ${token}`;
  const assets = new Map(
    Object.entries(stocks).map(([ticker, s]) => [s.token, { ticker, feed: s.clFeed }]),
  );
  for (const [ticker, views] of Object.entries(known.former ?? {}))
    for (const view of views) {
      const feed = stocks[ticker]?.clFeed;
      if (feed) assets.set(view, { ticker: `${ticker} (former view)`, feed });
    }
  const inWords = (call: timelock.TimelockCall): string => {
    const registry = a && registryIn(call, a);
    if (registry) return registry;
    const text = a
      ? timelock.inWords(call, { ...a, assets })
      : `AN UNKNOWN CALL to ${getAddress(call.to)}, function ${call.data.slice(0, 10)}.`;
    if (!a || !timelock.isKnown(call, { ...a, assets })) faults.push(text);
    return text;
  };
  const inProposal = (mode: Hex, executionData: Hex): string[] => {
    const lines = callsIn(executionData, inWords, known);
    if (lines.length === 1 && lines[0]?.endsWith(UNREADABLE)) faults.push(UNREADABLE);
    else faults.push(...hiddenIn(mode, executionData));
    return lines;
  };

  if (isAddressEqual(to, safe) && data === "0x")
    return ["0 ETH go from this Safe to itself: nothing changes."];
  const abi = abiOf(to, a);
  /** No step sends this from a Safe itself, whatever a proposal may do with it. */
  const otherwise = (): string[] => {
    const before = faults.length;
    const text = inWords({ to, value: 0n, data });
    if (faults.length === before) faults.push(text);
    return [text];
  };
  if (!abi) return otherwise();
  let call: { functionName: string; args?: readonly unknown[] };
  try {
    call = decodeFunctionData({ abi, data });
  } catch {
    return otherwise();
  }
  const args = (call.args ?? []) as never[];
  const [x, y, z] = args as [never, never, never];
  // The pool's shares are a token too, with the functions and the six decimals of USDC.
  const isUsdc = isAddressEqual(to, PINNED.usdg.address);
  const held = (units: bigint): string => (isUsdc ? usdc(units) : `${amount(units)} pool shares`);
  switch (call.functionName) {
    case "approve":
      return [`${capital(nameOf(x))} may take up to ${held(y)} from this Safe.`];
    case "transfer":
      return [
        `A PLAIN TRANSFER of ${held(y)} to ${nameOf(x)}. ${isUsdc ? "A contract does not count it." : "Whoever has pool shares can take their value out of the pool."}`,
      ];
    case "deposit":
      return [`${usdc(x)} go into the pool. At least ${amount(z)} pool shares go to ${nameOf(y)}.`];
    case "withdrawInstant":
      return [`${amount(x)} pool shares are given back. At least ${usdc(z)} go to ${nameOf(y)}.`];
    case "requestWithdraw":
      return [
        `${amount(x)} pool shares go into the queue for withdrawals. Their value will go to ${nameOf(y)}. This cannot be cancelled.`,
      ];
    case "bookTransfer":
      return [
        "USDC that reached the pool by a plain transfer counts as its cash. No shares are made for it.",
      ];
    case "closeDeposits":
      return [
        "Nobody but the treasury can deposit in the pool any more, at once. Withdrawals go on as before.",
      ];
    case "fundBounty":
      return [
        `${usdc(x)} go into the fund that pays the bounties. They cannot be taken out again.`,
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
        ...inProposal(mode, executionData),
      ];
    }
    case "execute": {
      const [mode, executionData] = args as unknown as [Hex, Hex];
      return [
        `Executes proposal ${proposalId(mode, executionData)}:`,
        ...inProposal(mode, executionData),
      ];
    }
    case "cancel":
      return [`Proposal ${x} is cancelled: nobody can execute it any more.`];
    default:
      return otherwise();
  }
}
/** Core's sentences do not have this one: `StockViews.setRegistry`. */
function registryIn({ to, data }: timelock.TimelockCall, a: Addresses): string | null {
  if (!isAddressEqual(to, a.stockViews)) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: stockViewsAbi, data });
    if (functionName !== "setRegistry") return null;
    const at = getAddress(args[0]);
    const pinned = isAddressEqual(at, PINNED.oracleRegistry.address);
    return `Views that are made from then on read Coinbase's registry at ${at}${pinned ? "" : ", WHICH IS NOT THE ONE IN contracts/config/chain.8453.json"}. The views that are there keep theirs.`;
  } catch {
    return null;
  }
}
/** Every call that a multisig's transactions make, those inside a proposal included. */
export function allCalls(transactions: readonly Transaction[]): timelock.TimelockCall[] {
  return transactions.flatMap(({ to, data }) => {
    try {
      const { functionName, args = [] } = decodeFunctionData({ abi: timelock.timelockAbi, data });
      if (functionName === "propose" || functionName === "execute")
        return timelock.callsOf(args[1] as Hex) ?? [];
    } catch {}
    return [{ to, value: 0n, data }];
  });
}
/**
 * The days on which a file sets other trading hours than the calendar of this checkout has. `mayClose`: a correction takes days
 * off that are beyond the manifest's quarters. On a closed day nobody trades, and the file's words name each one.
 */
export function calendarFaults(
  transactions: readonly Transaction[],
  { calendar: at }: Pick<Addresses, "calendar">,
  mayClose = false,
): string[] {
  const found = allCalls(transactions).flatMap(({ to, data }) => {
    if (!isAddressEqual(to, at)) return [];
    try {
      const { functionName, args } = decodeFunctionData({ abi: exchangeCalendarAbi, data });
      if (functionName !== "setSessions") return [];
      const [days, sessions] = args;
      if (!mayClose || days.length !== sessions.length)
        return timelock.sessionFaults(days, sessions);
      const isOpen = (i: number) => sessions[i]?.openTs !== 0n || sessions[i]?.closeTs !== 0n;
      return timelock.sessionFaults(
        days.filter((_, i) => isOpen(i)),
        sessions.filter((_, i) => isOpen(i)),
      );
    } catch {
      return ["a call to the calendar that cannot be read"];
    }
  });
  return [...new Set(found)];
}
const UNREADABLE = "CALLS THAT CANNOT BE READ";
function callsIn(
  executionData: Hex,
  inWords: (call: timelock.TimelockCall) => string,
  known: Known,
): string[] {
  const calls = timelock.callsOf(executionData);
  const words = calls ? [...calls.map(inWords), ...budgetLine(calls, known)] : [UNREADABLE];
  return words.map((line) => `   - ${line}`);
}
/**
 * What the budgets in a proposal add up to: a budget with two zeros too many or too few is a valid one, and has to show (review
 * of 2026-12-24, L-2). A file has the number of markets only when it sets the template too.
 */
function budgetLine(
  calls: readonly timelock.TimelockCall[],
  { addresses: a, stocks }: Known,
): string[] {
  if (!a) return [];
  const read = (to: Address, abi: Abi, name: string) =>
    calls.flatMap((call) => {
      if (!isAddressEqual(call.to, to)) return [];
      try {
        const { functionName, args = [] } = decodeFunctionData({ abi, data: call.data });
        return functionName === name ? [args] : [];
      } catch {
        return [];
      }
    });
  type Asset = { budgetAbove: bigint; budgetRange: bigint; listed: boolean };
  const own = (read(a.allowList, stockTokenAllowListAbi, "setAsset") as [Address, Asset][])
    .filter(([, asset]) => asset.listed)
    .map(([token, asset]) => ({
      ticker: Object.entries(stocks).find(([, s]) => isAddressEqual(s.token, token))?.[0] ?? token,
      ...asset,
    }));
  if (own.length === 0) return [];
  const each = new Map<string, string[]>();
  for (const { ticker, budgetAbove: above, budgetRange: range } of own) {
    const text =
      above === range ? usdc(above) : `${usdc(above)} (above) and ${usdc(range)} (range)`;
    each.set(text, [...(each.get(text) ?? []), ticker]);
  }
  const budgets = [...each].map(([text, of]) => `${text} for each market of ${of.join(", ")}`);
  const day = (strikes: number, ranges: number) =>
    usdc(
      own.reduce(
        (sum, x) => sum + BigInt(strikes) * x.budgetAbove + BigInt(ranges) * x.budgetRange,
        0n,
      ),
    );
  const [strikeBps, edgeBps] = (read(a.factory, marketFactoryAbi, "setTemplate").at(-1) ?? []) as
    | [readonly number[], readonly number[]]
    | [];
  const [strikes, ranges] = [strikeBps?.length ?? 0, edgeBps?.length ? 1 : 0];
  const markets = own.length * (strikes + ranges);
  const total = strikeBps
    ? `A day has ${markets} market${markets === 1 ? "" : "s"} and can cost the pool ${day(strikes, ranges)} at most`
    : `A day of these stocks can cost the pool ${day(1, 0)} at most with one market a stock, and ${day(2, 1)} with three`;
  return [`IN ALL: ${budgets.join("; ")}. ${total}.`];
}
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a signer cannot judge, or could not see, in these transactions. Empty for everything that launch:batch writes. */
export function strangeIn(
  transactions: readonly Transaction[],
  safe: Address,
  known: Known,
): string[] {
  const faults: string[] = [];
  for (const tx of transactions) describe(tx, safe, known, faults);
  return [...new Set(faults)];
}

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
