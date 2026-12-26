// Writes the file with which a multisig does the next step of the launch: `bun run launch:batch`, see BATCH_USAGE. It reads
// the chain, tries the calls on a copy of it, and says what they do. It sends nothing: the signers open the file in Safe's
// Transaction Builder, compare it with the printed lines (launch:read says them again from the file) and sign.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  calendar,
  type leftOut,
  lMSRMarketAbi,
  marketFactoryAbi,
  steps,
  stockTokenAllowListAbi,
  timelock,
} from "@closari/core";
import { type Address, type Hex, isAddressEqual } from "viem";
import {
  BATCH_USAGE,
  type Batch,
  budgetOf,
  buildBatch,
  builderFile,
  type Call,
  type ChainState,
  calendarPlan,
  callsHash,
  daysOf,
  type Kind,
  type KnownDay,
  parseBatchArgs,
  SIGNING,
  TEST_DEPOSIT,
} from "./batch.ts";
import { CHAIN_ID, RPC } from "./chain.ts";
import { confirm, type Role } from "./deploy.ts";
import { type CapProposal, disclosureProblem, GET, type Get, openingIsIn } from "./deposit-cap.ts";
import { fullFeeProblem, withFullFee } from "./due.ts";
import { FILES, notedPath, titleOf } from "./files.ts";
import { forgeTest } from "./forge.ts";
import { writeInput } from "./input.ts";
import { leftOutAhead, leftOutLines } from "./left-out-days.ts";
import { depositorOf } from "./manifest.ts";
import { type Open, openDeployment, readState, runCommand } from "./open.ts";
import { capProposals } from "./pool-level.ts";
import { delayLine, noteProposal, pendingLine } from "./post-config.ts";
import { viewsAreThere } from "./post-deploy.ts";
import { CONTRACTS_DIR, writeJson } from "./predict.ts";
import { operations, type Pending, stillPending } from "./proposals.ts";
import { hashLines, readSafe } from "./safe-tx.ts";
import { madeByHub } from "./stock-views.ts";
import { ask, complain, say } from "./terminal.ts";
import { makeTry, parseTry } from "./try-safe.ts";
import { type VoidMarket, voidedMarkets, voidProblem, voidSteps } from "./void.ts";
import { amount, inWords, stockName, usdc } from "./words.ts";

/**
 * These have to work also when a value is wrong, a proposal is pending or the RPC refuses a search through old blocks: they
 * read only the newest state, and only the calls themselves are tried.
 */
const ALWAYS: ReadonlySet<Kind["name"]> = new Set([
  ...(["pause", "close-deposits", "cancel", "withdraw", "skip", "skip-next"] as const),
  ...(["guardian-start"] as const),
  ...(["unskip", "void"] as const),
]);
/** These put stocks on the list or let a day be listed: every stock needs its view, and the right one. */
const NEEDS_VIEWS: ReadonlySet<Kind["name"]> = new Set([
  ...(["setup", "budgets", "correct", "deposit-cap", "resume"] as const),
]);
const PROPOSES: ReadonlySet<Kind["name"]> = new Set([
  ...(["final-delay", "full-fee", "budgets", "correct", "deposit-cap"] as const),
  ...(["tiers", "registry"] as const),
]);

/** What the steps before this one have to leave behind, besides the timelock's delay and the pool. */
export type Before = {
  /** Listing is paused on the chain. */
  paused: boolean;
  /** A day has been listed already. */
  hasListed: boolean;
  /** The known days that the guardian has not left out yet. */
  notSkipped: readonly Pick<leftOut.LeftOutDay, "ticker" | "day">[];
  /** The manifest's opening amount. */
  opening: bigint;
};
const GUARDIAN_FIRST =
  "the guardian's batch comes before the setup: bun run launch:batch --guardian-start";
/** What speaks against this step now; null when nothing does. */
export function outOfOrder(
  kind: Kind,
  chain: Pick<ChainState, "delay" | "pool">,
  pending: readonly Pick<Pending, "id">[],
  before: Before,
): string | null {
  if (kind.name === "cancel")
    return pending.some(({ id }) => id === kind.id)
      ? null
      : `no proposal ${kind.id} is pending: it was executed or cancelled, or never made`;
  if (ALWAYS.has(kind.name)) return null;
  const isSetUp = chain.delay > 0n;
  if (kind.name === "setup") {
    if (isSetUp) return "the setup has run already: --correct changes single settings";
    if (pending.length)
      return "a proposal is pending, and without a delay anybody can execute it now: cancel it before the setup";
    // From the setup on anybody can list a day, also one that will be void, before the money and the checks are through.
    if (!before.paused) return `listing is OPEN on the chain, and ${GUARDIAN_FIRST}`;
    const days = before.notSkipped.map(({ ticker, day }) => `${ticker} ${day}`);
    return days.length ? `not left out yet: ${days.join(", ")}. ${GUARDIAN_FIRST}` : null;
  }
  if (!isSetUp) return "the setup comes before this: without a delay the timelock protects nothing";
  if (pending.length && PROPOSES.has(kind.name))
    return "a proposal is pending: execute it or cancel it before the next one";
  if (pending.length && kind.name === "resume")
    return "a proposal is pending: execute it or cancel it before listing goes on";
  const { supply } = chain.pool;
  // Once a day was listed the opening is long over, and the pool may be worth less: launch:pool says what it needs.
  const isShort = !before.hasListed && !openingIsIn(chain.pool, before.opening);
  if (kind.name === "resume" && isShort)
    return `the opening amount of ${usdc(before.opening)} is not in the pool yet: --fund comes before listing`;
  if (kind.name === "test-deposit" && supply > 0n)
    return "the pool has shares already: the opening deposit is done";
  if ((kind.name === "fund" || kind.name === "top-up") && supply === 0n)
    return "make the test deposit, look at the shares and take a part of it back before the rest goes in";
  if (kind.name === "fund" && supply === TEST_DEPOSIT)
    return "take a part of the test deposit back before the rest goes in: that shows the way out works";
  if (kind.name === "deposit-cap" && (supply === 0n || supply === TEST_DEPOSIT))
    return "the treasury's test deposit and test withdrawal come before this: no stranger is the first in the pool, and the way out has to work";
  if (kind.name === "deposit-cap" && isShort)
    return `the opening amount of ${usdc(before.opening)} is not in the pool yet: --fund comes before others can deposit`;
  return null;
}

/** Each market of a void as the chain has it, and the chain's time. A market that cannot be voided stops the command. */
async function readMarkets(
  { client, manifest, deployment, block: blockNumber }: Open,
  addresses: readonly Address[],
): Promise<{ markets: VoidMarket[]; now: bigint }> {
  const { timestamp: now } = await client.getBlock({ blockNumber });
  const known = { stocks: manifest.assets, former: deployment.formerViews };
  const markets = await Promise.all(
    addresses.map(async (address) => {
      const isOurs = await client.readContract({
        ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber },
        functionName: "isMarket",
        args: [address],
      });
      if (!isOurs) return null;
      const market = { address, abi: lMSRMarketAbi, blockNumber } as const;
      const [{ token, dayId, haltTs }, state] = await Promise.all([
        client.readContract({ ...market, functionName: "config" }),
        client.readContract({ ...market, functionName: "state" }),
      ]);
      const ticker = stockName(token, known) ?? token;
      return { address, ticker, dayId, haltTs, isOpen: state === 0 };
    }),
  );
  const problems = markets
    .map((market, i) => voidProblem(market, addresses[i] as Address, now))
    .filter((problem) => problem !== null);
  if (problems.length) throw new Error(problems.join("\n"));
  return { markets: markets as VoidMarket[], now };
}

/** Every market of a trading day that is still open. For the emergency in which nobody has time to look for addresses. */
async function openMarketsOf(
  { client, manifest, deployment, block: blockNumber }: Open,
  day: string,
): Promise<Address[]> {
  const factory = { address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber };
  // A former view's markets go on until they are settled, also when it is off the list.
  const tokens = [
    ...Object.values(manifest.assets).map(({ token }) => token),
    ...Object.values(deployment.formerViews ?? {}).flat(),
  ];
  const all = await Promise.all(
    tokens.map((token) =>
      client.readContract({
        ...{ ...factory, functionName: "marketsOf", args: [token, calendar.dayIdOf(day)] },
      }),
    ),
  );
  const markets = all.flat();
  const states = await Promise.all(
    markets.map((address) =>
      client.readContract({ address, abi: lMSRMarketAbi, functionName: "state", blockNumber }),
    ),
  );
  const open = markets.filter((_, i) => states[i] === 0);
  if (open.length === 0) throw new Error(`no market of ${day} is open`);
  return open;
}

type Former = { ticker: string; view: Address };
/** The former views that are on the list still: until the owner's batch takes one off, anybody can list a day with it. */
async function listedFormer({ client, deployment, block: blockNumber }: Open): Promise<Former[]> {
  const all = Object.entries(deployment.formerViews ?? {}).flatMap(([ticker, views]) =>
    views.map((view): Former => ({ ticker, view })),
  );
  const list = { address: deployment.addresses.allowList, abi: stockTokenAllowListAbi } as const;
  const assets = await Promise.all(
    all.map(({ view }) =>
      client.readContract({ ...list, functionName: "asset", args: [view], blockNumber }),
    ),
  );
  return all.filter((_, i) => assets[i]?.listed);
}
/** The days of a skip for a stock's former views. One that has listed a day already is told: only a void ends that. */
async function formerPairs(
  open: Open,
  ticker: string,
  days: readonly number[],
  print: (line: string) => void,
): Promise<[Address, number][]> {
  const { client, deployment, block: blockNumber } = open;
  const former = (await listedFormer(open)).filter((x) => ticker === "all" || x.ticker === ticker);
  const pairs = former.flatMap((x) => days.map((day) => ({ ...x, day })));
  const infos = await Promise.all(
    pairs.map(({ view, day }) =>
      client.readContract({
        ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber },
        ...{ functionName: "dayInfo", args: [view, day] },
      }),
    ),
  );
  return pairs.flatMap(({ ticker: own, view, day }, i): [Address, number][] => {
    if (infos[i]?.createdTs === 0n) return [[view, day]];
    print(
      `NOTICE: the former view of ${own} is listed for ${calendar.isoOf(day)} already, and a skip does not change that: --void ends its markets before 9:30 ET`,
    );
    return [];
  });
}

/** The same known day for the stock's former views that are on the list, without those that have it already. */
async function formerDays(open: Open, days: readonly leftOut.LeftOutDay[]): Promise<KnownDay[]> {
  const { client, deployment, block: blockNumber } = open;
  const factory = { address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber };
  const all = (await listedFormer(open)).flatMap(({ ticker, view }) =>
    days.filter((day) => day.ticker === ticker).map((day): KnownDay => ({ ...day, token: view })),
  );
  const isDone = await Promise.all(
    all.map(async ({ token, day }) => {
      const args = [token as Address, calendar.dayIdOf(day)] as const;
      const [isSkipped, { createdTs }] = await Promise.all([
        client.readContract({ ...factory, functionName: "isSkipped", args }),
        client.readContract({ ...factory, functionName: "dayInfo", args }),
      ]);
      return isSkipped || createdTs !== 0n;
    }),
  );
  return all.filter((_, i) => !isDone[i]);
}

/** The known days ahead of the manifest's stocks on which they must not be listed, without those that the chain has already. */
async function daysToSkip(
  open: Open,
  print: (line: string) => void,
  mustHaveOne: boolean,
): Promise<KnownDay[]> {
  const { client, manifest, deployment, block: blockNumber } = open;
  const { timestamp } = await client.getBlock({ blockNumber });
  const today = Math.floor(Number(timestamp) / 86_400);
  for (const line of leftOutLines(Object.keys(manifest.assets), today)) print(line);
  const ahead = Object.keys(manifest.assets).flatMap((ticker) => leftOutAhead(ticker, today));
  const isSet = await Promise.all(
    ahead.map(({ ticker, day }) =>
      client.readContract({
        ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber },
        functionName: "isSkipped",
        args: [manifest.assets[ticker]?.token as Address, calendar.dayIdOf(day)],
      }),
    ),
  );
  const own: KnownDay[] = ahead.filter((_, i) => !isSet[i]);
  const days = [...own, ...(await formerDays(open, ahead))].sort((a, b) =>
    a.day.localeCompare(b.day),
  );
  if (days.length === 0 && mustHaveOne)
    throw new Error(
      `there is nothing to sign: ${ahead.length ? "every known day ahead is left out on the chain already" : "no such day ahead is known"}`,
    );
  return days;
}

/**
 * A stock whose view is replaced, because Coinbase moved to another registry, is another stock to the factory: it would list a
 * day for the new view that the old one has already. So before the owner's batch puts the new one on the list, the guardian
 * leaves out for it every day that the old one has listed or can still list until then. The commands that are missing.
 */
async function doubleDays(open: Open, delay: bigint): Promise<string[]> {
  const { client, manifest, deployment, block: blockNumber } = open;
  const { timestamp: now } = await client.getBlock({ blockNumber });
  const stillListed = await listedFormer(open);
  // The old view goes off the list in the same batch, and until it is executed anybody can list with it.
  const until = Number(now + delay + SIGNING);
  const today = Math.floor(Number(now) / 86_400);
  const ahead = calendar
    .sessionsBetween(calendar.isoOf(today - 1), calendar.isoOf(Math.ceil(until / 86_400) + 7))
    .filter((s) => BigInt(s.closeTs) > now && steps.bellBefore(s.dayId) <= until);
  const found = await Promise.all(
    Object.entries(deployment.formerViews ?? {}).map(async ([ticker, former]) => {
      const view = manifest.assets[ticker]?.token;
      const old = former.at(-1);
      if (!view || !old || ahead.length === 0) return [];
      // It was replaced on the list before.
      if (!stillListed.some(({ view: at }) => isAddressEqual(at, old))) return [];
      const isSkipped = await Promise.all(
        ahead.map(({ dayId }) =>
          client.readContract({
            ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber },
            functionName: "isSkipped",
            args: [view, dayId],
          }),
        ),
      );
      const [first, last] = [ahead[0]?.iso, ahead.at(-1)?.iso];
      return isSkipped.every(Boolean)
        ? []
        : [
            `bun run launch:batch --skip ${ticker} ${first}${first === last ? "" : `..${last}`} --new-views`,
          ];
    }),
  );
  return found.flat();
}

/** A skip changes nothing for a day that is listed or over. */
async function checkNotListed(open: Open, ticker: string, days: number[]): Promise<void> {
  const { client, manifest, deployment, block: blockNumber } = open;
  const { timestamp: now } = await client.getBlock({ blockNumber });
  const past = days.find((day) => {
    const session = calendar.sessionFor(calendar.isoOf(day));
    return session ? BigInt(session.openTs) <= now : BigInt((day + 1) * 86_400) <= now;
  });
  if (past !== undefined)
    throw new Error(
      `${calendar.isoOf(past)} lies in the past or has begun: a skip changes nothing for it`,
    );
  for (const [name, { token }] of Object.entries(manifest.assets)) {
    if (ticker !== "all" && ticker !== name) continue;
    const infos = await Promise.all(
      days.map((day) =>
        client.readContract({
          ...{ address: deployment.addresses.factory, abi: marketFactoryAbi, blockNumber },
          functionName: "dayInfo",
          args: [token, day],
        }),
      ),
    );
    const at = infos.findIndex(({ createdTs }) => createdTs !== 0n);
    if (at >= 0)
      throw new Error(
        `${name} is listed for ${calendar.isoOf(days[at] as number)} already, and a skip does not change that: --void ends its markets before 9:30 ET`,
      );
  }
}

/** Every proposal that somebody can still execute, from the timelock's events. */
async function pendingNow(
  { client, deployment, block }: Open,
  print: (line: string) => void,
): Promise<Pending[]> {
  const { timelock: at } = deployment.addresses;
  const { proposed } = await operations(client, at, BigInt(deployment.block), block, print);
  return stillPending(client, at, proposed, block);
}

/**
 * What the checks must find once the batch has run: the phase the chain is in, moved on by the batch. A listed day keeps its
 * times whatever the calendar says, and a correction leaves out the days that need the guardian first.
 */
export function phaseAfter(
  kind: Kind,
  { manifest: m }: Pick<Open, "manifest">,
  { delay, config }: ChainState,
) {
  const raised = Object.entries(m.assets).some(([ticker, { token }]) => {
    const now = config?.assets.find((x) => isAddressEqual(x.token, token))?.asset.budgetAbove;
    const [canary, launch] = [budgetOf(m, ticker, "canary"), budgetOf(m, ticker, "launch")];
    return launch !== canary && now === launch;
  });
  const plan = config && calendarPlan(m, config, delay);
  const near = kind.name === "correct" ? (plan?.near.map(({ day }) => day) ?? []) : [];
  const final =
    kind.name === "final-delay" ||
    (kind.name === "deposit-cap" && kind.withFinalDelay) ||
    delay === BigInt(m.timelock.delaySeconds);
  return {
    LAUNCH_BUDGETS: "budgets" in kind ? kind.budgets : raised ? "launch" : "canary",
    LAUNCH_DELAY: final ? "final" : "launch",
    LAUNCH_OTHER_DAYS: [...(plan?.locked ?? []), ...near].join(","),
  };
}

/** A proposal that somebody could execute before a file is signed is not cancelled in the same file: the file would fail. */
const CANCEL_TOGETHER = 1_800n;
/** What closing deposits has to stop as well: a waiting proposal that opens them again once its hour is over. */
export function closing(
  cap: bigint,
  waiting: readonly CapProposal[] | null,
  now: bigint,
): { cancel: Hex[]; notes: string[] } {
  if (waiting === null)
    return {
      cancel: [],
      notes: [
        "THE RPC DID NOT SAY WHETHER A PROPOSAL WAITS THAT OPENS DEPOSITS AGAIN. Look for one with another RPC (bun run launch:pool), and cancel it.",
      ],
    };
  const opening = waiting.filter((proposal) => proposal.cap > 0n);
  if (cap === 0n && opening.length === 0)
    throw new Error("deposits are closed already, and no proposal waits that opens them");
  const early = opening.filter(({ ready }) => ready > now + CANCEL_TOGETHER);
  const late = opening.filter((proposal) => !early.includes(proposal));
  return {
    cancel: early.map(({ id }) => id),
    notes: late.map(
      ({ id }) =>
        `NOT CLOSED FOR GOOD YET: anybody can execute proposal ${id} now or very soon, and it opens deposits again. Sign this file, then at once: bun run launch:batch --cancel ${id}. If somebody was faster, close once more.`,
    ),
  };
}

/** What the outside answers: a person, and the services. */
export type Outside = { ask: (question: string) => string | null; get: Get };
/** What has to be so before the owner signs that deposits open, and a person's word that somebody has looked. */
async function beforeOpening({ manifest: m, mode }: Open, { ask, get }: Outside): Promise<void> {
  const { site } = m.service.domains;
  // A rehearsal's pool is on a copy of the chain, which no service watches.
  const problem =
    mode === "live" ? await disclosureProblem(m.service.domains, depositorOf(m), get) : null;
  if (problem) throw new Error(`the pool does not open before its risks are shown: ${problem}`);
  confirm(
    site,
    ask,
    `One hour after the owner has signed, anybody can open the pool for everybody. Has somebody looked at the pool page with its risks at https://${site}, on mainnet? Is there a legal yes?`,
  );
}

/**
 * The guardian keeps a --close-deposits ready in the app, one signature short. A Safe executes its transactions in the order
 * of their nonces, and one nonce once: whatever else the guardian does has to take that nonce, and uses up the prepared one.
 */
export function besidePrepared(name: Kind["name"], role: Role, nonce: bigint): string[] {
  if (role !== "guardian") return [];
  if (name === "close-deposits")
    return [
      "To keep it ready for later: ONE signer signs it in the app, and nobody executes it. With all signatures anybody could send it.",
    ];
  return [
    `Does the app give a later nonce than ${nonce}? Then a prepared --close-deposits waits there, and this could not be executed before it. Set the nonce ${nonce} in the app. This then takes its place: prepare --close-deposits anew afterwards.`,
  ];
}

export async function makeBatch(
  asked: Kind,
  path: string | undefined,
  print: (line: string) => void,
  now = Date.now(),
  outside: Outside = { ask, get: GET },
): Promise<{ batch: Batch; files: string[] }> {
  const open = await openDeployment(path, print);
  const { manifest, tokens, hash, client, deployment, block, mode, url } = open;
  const { recordPath, recordFile } = open;
  const { addresses } = deployment;
  const alone = ALWAYS.has(asked.name);
  const chain = await readState(open, !alone);
  const { timestamp } = await client.getBlock({ blockNumber: block });
  const stops =
    asked.name === "close-deposits"
      ? closing(chain.pool.cap, await capProposals(open, print), timestamp)
      : null;
  const kind: Kind =
    stops && asked.name === "close-deposits"
      ? { ...asked, cancel: stops.cancel }
      : asked.name === "skip-next" || asked.name === "guardian-start"
        ? { ...asked, days: await daysToSkip(open, print, asked.name === "skip-next") }
        : asked.name === "void" && asked.day
          ? { ...asked, markets: await openMarketsOf(open, asked.day) }
          : (asked.name === "skip" || asked.name === "unskip") && !asked.newViews
            ? { ...asked, former: await formerPairs(open, asked.ticker, daysOf(asked), print) }
            : asked;
  // An emergency waits for no search through the timelock's history, and does not fail with it.
  const pending =
    kind.name === "cancel"
      ? await stillPending(client, addresses.timelock, [kind], block)
      : alone
        ? []
        : await pendingNow(open, print);
  for (const p of pending) print(pendingLine(p));
  const notSkipped = kind.name === "setup" ? await daysToSkip(open, () => {}, false) : [];
  const problem = outOfOrder(kind, chain, pending, {
    ...{ notSkipped, opening: BigInt(manifest.pool.openingAmount) },
    paused: chain.config?.paused ?? false,
    hasListed: chain.config?.hasListed ?? false,
  });
  if (problem) throw new Error(problem);
  const early = kind.name === "full-fee" && fullFeeProblem(manifest, chain.delay, timestamp);
  if (early) throw new Error(early);
  if (kind.name === "resume") print(delayLine(chain.delay, manifest));
  if (kind.name === "deposit-cap") await beforeOpening(open, outside);
  if (kind.name === "skip") await checkNotListed(open, kind.ticker, daysOf(kind));
  if (kind.name === "skip-next" || kind.name === "guardian-start")
    for (const { ticker, day, token } of kind.days)
      if (!token) await checkNotListed(open, ticker, [calendar.dayIdOf(day)]);
  if (NEEDS_VIEWS.has(kind.name) && !(await viewsAreThere(open, print)))
    throw new Error(`the ${kind.name} batch waits for the views: bun run launch:views`);
  if (kind.name === "setup" || kind.name === "resume")
    for (const line of leftOutLines(Object.keys(manifest.assets), Math.floor(now / 86_400_000)))
      print(line);
  const double = kind.name === "correct" ? await doubleDays(open, chain.delay) : [];
  if (double.length)
    throw new Error(
      `the guardian comes first, or a day would be listed twice, once for each view:\n${double.join("\n")}`,
    );
  const voided = kind.name === "void" ? await readMarkets(open, kind.markets) : null;
  if (kind.name === "void" && asked.name === "void" && asked.day)
    print(
      `the chain's time ${new Date(Number(timestamp) * 1_000).toISOString().replace(".000Z", "Z")}, and this computer's ${new Date(now).toISOString().slice(0, 19)}Z. The guardian can void while the chain's is before the end of trading`,
    );
  const batch = buildBatch(kind, manifest, addresses, hash, chain);
  const { from } = batch;
  // Whatever names a stock names its view, and only one that our hub has made.
  const hub = await madeByHub(client, deployment, tokens, batch.transactions);
  if (hub.faults.length)
    throw new Error(`not our views, so no file was written:\n${hub.lines.join("\n")}`);
  const known = { addresses, stocks: manifest.assets, former: deployment.formerViews };
  const origin = await voidedMarkets(client, addresses, known, batch.transactions);
  const recorded = deployment.multisigs[from.role];
  if (!isAddressEqual(recorded, from.address))
    throw new Error(
      `the record of the deploy has ${recorded} as the ${from.role} multisig, not ${from.address}: launch:read would refuse the file`,
    );

  // The same calls from the same account on a copy of the chain, and then every check on the result.
  const folder = FILES[mode];
  const rehearsal = `${folder}/tried.json`;
  const columns = (list: Call[]) => [list.map((t) => t.to), list.map((t) => t.data)];
  const [to, data] = columns(batch.transactions);
  const [laterTo, laterData] = columns(batch.later);
  writeJson(join(CONTRACTS_DIR, rehearsal), {
    ...{ sender: batch.from.address, to, data, wait: String(batch.wait), laterTo, laterData },
  });
  const env = { ...phaseAfter(kind, open, chain), LAUNCH_REHEARSAL: rehearsal };
  // The check that follows the calls has to expect what they set.
  if (kind.name === "full-fee") writeInput(withFullFee(open.raw), hash);
  // After a change of the registry the stocks' new views are still to be made, so the settings cannot be compared yet.
  const only = alone
    ? "test_showsThePool"
    : kind.name === "registry"
      ? "test_theDeployIsAsItWas"
      : undefined;
  if (!(await forgeTest("test/fork/PostConfig.t.sol", recordFile, url, env, print, { only })))
    throw new Error("the batch fails on a copy of the chain, so no file was written: see above");

  const isRehearsal = mode === "local";
  const files: string[] = [];
  const write = (suffix: string, words: string[], calls: Call[]) => {
    const file = `${folder}/${kind.name}${suffix}.json`;
    const name = titleOf(kind.name, { isRehearsal, executes: suffix !== "" });
    const content = builderFile(name, words, from.address, calls, now);
    writeJson(join(CONTRACTS_DIR, file), content);
    files.push(`contracts/${file}`);
  };
  write("", batch.words, batch.transactions);
  // A proposal that fails must not keep another one from being executed: each has a file of its own.
  const second = (i: number) => `-execute${i === 0 ? "" : `-${i + 1}`}`;
  for (const [i, execute] of batch.later.entries()) {
    write(second(i), inWords([execute], from.address, known), [execute]);
    writeFileSync(join(CONTRACTS_DIR, folder, `${kind.name}${second(i)}.hex`), execute.data);
  }
  for (const id of batch.ids)
    noteProposal(notedPath(recordPath), {
      ...{ id, step: batch.name, manifestHash: hash, words: batch.words },
    });

  print("");
  print(`${titleOf(kind.name, { isRehearsal })}, tried on a copy of the chain at block ${block}:`);
  for (const line of batch.words) print(line);
  for (const line of [...hub.lines, ...origin.lines]) print(line);
  for (const line of [...batch.notes, ...(stops?.notes ?? [])]) print(line);
  print(`signed by       the ${from.role} multisig, ${from.address}`);
  print(`calls hash      ${callsHash(from.address, batch.transactions)}`);
  // The Safe's next nonce. When something else waits in the app already, it gives a later one.
  const { nonce, version } = await readSafe(client, from.address);
  for (const line of hashLines(from.address, batch.transactions, nonce, version)) print(line);
  for (const line of besidePrepared(kind.name, from.role, nonce)) print(line);
  print(`file            ${files[0]}`);
  print(`every signer    bun run launch:read ${files[0]} --nonce ${nonce}`);
  print(
    "                with the nonce that the app shows, and compares the lines with these. Give them the calls hash on",
  );
  print(
    "                a call, or another way than the file. Then the safeTxHash in the app, and both hashes on the device",
  );
  for (const [i, execute] of batch.later.entries()) {
    const wait = timelock.duration(batch.wait);
    const which = batch.later.length > 1 ? `, proposal ${i + 1} of ${batch.later.length}` : "";
    print(
      `then            ${wait} after the proposal, anybody with a little ETH, in Git Bash${which}:`,
    );
    print(
      `                cast send ${execute.to} "$(cat contracts/${folder}/${kind.name}${second(i)}.hex)" --chain ${CHAIN_ID} --rpc-url "$${RPC}" --ledger --hd-path "<path>"`,
    );
    print(
      `                or a multisig with ${files[i + 1]}, calls hash ${callsHash(from.address, [execute])}`,
    );
  }
  if (batch.ids.length)
    print("commit          contracts/deployments/8453-proposals.json, which has the proposal's id");
  if (kind.name === "setup")
    print("If it fails when it is signed, nothing is left behind: make a new file and sign that.");
  if (voided && kind.name === "void") {
    print("");
    for (const line of voidSteps(voided.markets, kind.reason, voided.now)) print(line);
  }
  if (["test-deposit", "fund", "top-up", "book", "resume"].includes(kind.name))
    print(
      `the pool        is worth ${usdc(chain.pool.navInstant)} now, for ${amount(chain.pool.supply)} shares`,
    );
  print(
    "Use the file once, then delete it. Look at the Safe's history before anybody signs it again.",
  );
  return { batch, files };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const trial = parseTry(argv);
  const parsed = typeof trial === "string" ? trial : trial ? null : parseBatchArgs(argv);
  if (typeof parsed === "string") {
    complain(`${parsed}\n${BATCH_USAGE}`);
    process.exitCode = 2;
  } else
    await runCommand(async () => {
      if (parsed) await makeBatch(parsed.kind, parsed.manifest, say);
      else if (trial) await makeTry((trial as { safe: Address }).safe, say);
      return true;
    });
}
