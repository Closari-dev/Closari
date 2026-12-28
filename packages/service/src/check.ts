// `main.ts --check [chain id]`: would the service start with these settings, and do its work? Each part says how it went on a
// line of its own. A check changes nothing: it sends no transaction, posts to no webhook and only reads the database. No
// line holds a value of a setting: the operator pastes them into a chat.
import { chain } from "@closari/core";
import {
  type Address,
  BaseError,
  createPublicClient,
  http,
  type PublicClient,
  RpcRequestError,
  TimeoutError,
  toHex,
} from "viem";
import type { AlertWebhooks } from "./alerts.ts";
import { type Contracts, discoverAll, discoverContracts, stakingStatus } from "./chain.ts";
import { ServiceConfigError } from "./env.ts";
import { safeErrorText } from "./errors.ts";
import { inParts, LOG_ADDRESSES_MAX, type LogFilter, rawGetLogs } from "./logs.ts";
import { isNodeBehind, isUnknownHere, rpcHttp } from "./rpc.ts";

/** Closari's mainnet: Base. */
export const LIVE_CHAIN_ID: number = chain.BASE.id;
/** anvil: its clock is whatever a test sets it to. */
export const MOCK_CHAIN_ID = 31337;
/** The newest block may be this old on the wall clock. */
export const FRESH_S = 120;

/** What does not hold, in words of our own: it is shown as it is. */
export class CheckFailure extends Error {}

/** Collects the parts of one check. */
export class SelfCheck {
  private failed = 0;

  constructor(
    private readonly service: string,
    private readonly write: (line: string) => void = (line) => console.log(line),
  ) {}

  /** Runs one part. `note` adds what it found to its line. Undefined when it failed: a part that needs its result is left
   *  out by the caller, for its cause is on the list already. */
  async part<T extends object | true>(
    what: string,
    run: (note: (text: string) => void) => T | Promise<T>,
    textOf: (e: unknown) => string = safeErrorText,
  ): Promise<T | undefined> {
    const notes: string[] = [];
    try {
      const value = await run((text) => notes.push(text));
      this.write(`  ok       ${what}${notes.length ? ` (${notes.join(", ")})` : ""}`);
      return value;
    } catch (e) {
      const ours = e instanceof CheckFailure || e instanceof ServiceConfigError;
      this.failed += 1;
      this.write(`  MISSING  ${what}: ${ours ? e.message : textOf(e)}`);
      return undefined;
    }
  }

  /** Something to know that is no fault. */
  notice(text: string): void {
    this.write(`  notice   ${text}`);
  }

  /** The last line and the exit code. */
  done(): 0 | 1 {
    this.write(
      this.failed
        ? `${this.service} check: ${this.failed} of these do not hold`
        : `${this.service} check passed`,
    );
    return this.failed ? 1 : 0;
  }
}

/** The chain id after `--check`, when there is one. */
export function wantedChain(argv: readonly string[]): number | undefined {
  const id = argv[argv.indexOf("--check") + 1];
  if (id === undefined) return undefined;
  if (!/^[1-9]\d{0,14}$/.test(id))
    throw new CheckFailure("the argument after --check must be a chain id");
  return Number(id);
}

export type ChainCheck = { chainId: number; client: PublicClient; contracts: Contracts };

/** Every RPC by itself: it serves the wanted chain, knows a block of the last two minutes and has the factory. Then the
 *  contracts that the factory names. */
export async function checkChain(
  check: SelfCheck,
  o: {
    rpcUrl: string;
    rpcUrl2?: string;
    /** The service uses a second RPC, so it must have one on the live chain. */
    needsSecond: boolean;
    factory: Address;
    startBlock?: bigint;
    wanted?: number;
    now?: () => number;
  },
): Promise<ChainCheck | undefined> {
  const now = o.now ?? Date.now;
  const one = (name: string, url: string) =>
    check.part(name, async (note) => {
      const client = createPublicClient({
        transport: http(url, { retryCount: 1, timeout: 8_000 }),
      }) as PublicClient;
      const chainId = await client.getChainId();
      note(`chain ${chainId}`);
      if (o.wanted !== undefined && chainId !== o.wanted)
        throw new CheckFailure(`it serves chain ${chainId}, not ${o.wanted}`);
      const head = await client.getBlock();
      const age = Math.floor(now() / 1_000) - Number(head.timestamp);
      if (chainId !== MOCK_CHAIN_ID) {
        if (age > FRESH_S) throw new CheckFailure(`its newest block is ${age} s old`);
        note(`newest block ${head.number}, ${Math.max(0, age)} s old`);
      }
      const code = await client.getCode({ address: o.factory });
      if (!code || code === "0x")
        throw new CheckFailure("there is no contract at FACTORY_ADDRESS on it");
      if (o.startBlock !== undefined && o.startBlock > head.number)
        throw new CheckFailure(`START_BLOCK is after its newest block ${head.number}`);
      return { chainId, client };
    });
  const first = await one("RPC_URL", o.rpcUrl);
  if (o.rpcUrl2 !== undefined) {
    const second = await one("RPC_URL_SECONDARY", o.rpcUrl2);
    const [url, url2] = [o.rpcUrl, o.rpcUrl2];
    if (first && second)
      await check.part("two different RPCs for one chain", () => {
        if (first.chainId !== second.chainId)
          throw new CheckFailure(`they serve chains ${first.chainId} and ${second.chainId}`);
        if (first.chainId === LIVE_CHAIN_ID && hostOf(url) === hostOf(url2))
          throw new CheckFailure("they have the same host, so they fail together");
        return true;
      });
  } else if (o.needsSecond && (o.wanted ?? first?.chainId) === LIVE_CHAIN_ID)
    await check.part("RPC_URL_SECONDARY", () => {
      throw new CheckFailure(`it is not set, and chain ${LIVE_CHAIN_ID} needs one`);
    });
  if (!first) return undefined;
  const contracts = await check.part("the factory's contracts", () =>
    discoverContracts(first.client, o.factory),
  );
  return contracts && { ...first, contracts };
}

/** Does this node say null for a transaction that nobody has sent? One that refuses the question instead cannot tell "not mined yet"
 *  from "no". Asked by itself, not in a batch: Base's largest free RPC answers most batches with null. */
export async function servesReceipts(url: string): Promise<boolean> {
  const client = createPublicClient({ transport: http(url, { retryCount: 1, timeout: 8_000 }) });
  const hash = toHex(crypto.getRandomValues(new Uint8Array(32)));
  try {
    for (const method of ["eth_getTransactionReceipt", "eth_getTransactionByHash"] as const)
      if ((await client.request({ method, params: [hash] })) !== null) return false;
    return true;
  } catch (e) {
    if (isUnknownHere(e) || (e instanceof BaseError && e.walk((x) => x instanceof RpcRequestError)))
      return false;
    throw e;
  }
}

/** The RPC that a service asks for its transactions, by the name of its setting, has to serve receipts. */
export const checkReceipts = (check: SelfCheck, name: string, url: string, instead: string) =>
  check.part(`receipts from ${name}`, async () => {
    if (!(await servesReceipts(url)))
      throw new CheckFailure(
        `no receipts: it does not answer null for a transaction that it does not know. ${instead}`,
      );
    return true;
  });

/** Staking, USDC and CLSR. On mainnet the staking contract comes after the others: that is said, and it is no fault. */
export const checkStaking = (check: SelfCheck, client: PublicClient, factory: Address) =>
  check.part("staking, USDC and CLSR", async (note) => {
    const c = await discoverAll(client, factory);
    if (c.clsr === null)
      note(
        (await stakingStatus(client, c.staking)) === "strange"
          ? "A CONTRACT THAT IS NOT OURS STANDS AT THE STAKING ADDRESS, or this build is older than our own: staking is not shown"
          : "staking is not deployed yet, so there is no CLSR",
      );
    return c;
  });

/** What a refusal says of itself, without its text: a provider's own can hold the key. */
function refusalOf(e: unknown): string {
  let said = "";
  if (e instanceof BaseError)
    e.walk((x) => {
      const { code, status } = x as { code?: unknown; status?: unknown };
      if (typeof code === "number") said = `code ${code}`;
      else if (typeof status === "number" && !said) said = `HTTP ${status}`;
      else if (x instanceof TimeoutError) said = "no answer in time";
      return said.startsWith("code");
    });
  return said || safeErrorText(e);
}

/** The event logs, asked for as the service will: every filter at once, over the opening page's range, and over as many
 *  blocks as that page may have when the chain has gone on for less since START_BLOCK. */
export function checkLogs(
  check: SelfCheck,
  o: {
    rpcUrl: string;
    filters: readonly LogFilter[];
    startBlock: bigint;
    span: bigint;
    maxAddresses?: number;
    confirmations?: number;
    /** Between two tries of a node that is behind. */
    pauseMs?: number;
  },
): Promise<true | undefined> {
  return check.part<true>("event logs on RPC_URL", async (note) => {
    const client = createPublicClient({
      transport: rpcHttp(o.rpcUrl, { batchSize: 100, retryCount: 1 }),
    });
    const getLogs = rawGetLogs(client);
    const target = (await client.getBlockNumber()) - BigInt(o.confirmations ?? 0);
    let [from, to] = [o.startBlock, o.startBlock + o.span - 1n];
    if (to > target) [from, to] = [target - o.span + 1n, target];
    if (from < 0n) from = 0n;
    const blocks = to - from + 1n;
    for (let tries = 1; ; tries++)
      try {
        await Promise.all(
          o.filters
            .flatMap((f) => inParts(f, o.maxAddresses ?? LOG_ADDRESSES_MAX))
            .map((f) =>
              getLogs({ address: f.address, events: f.events, fromBlock: from, toBlock: to }),
            ),
        );
        note(`${blocks} blocks in one request`);
        return true as const;
      } catch (e) {
        if (!isNodeBehind(e))
          throw new CheckFailure(
            `eth_getLogs over ${blocks} blocks is refused (${refusalOf(e)}): the service needs an RPC that serves such a range`,
          );
        if (tries === 5)
          throw new CheckFailure("its nodes stay behind the block that it calls the newest");
        await Bun.sleep(o.pauseMs ?? 1_000);
      }
  });
}

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).hostname.toLowerCase() : url);

/** Both severities have somewhere to go. Nothing is posted. */
export function checkWebhooks(
  check: SelfCheck,
  hooks: AlertWebhooks,
  chainId: number | undefined,
): Promise<true | undefined> {
  return check.part<true>("the alert webhooks (nothing was posted)", (note) => {
    const problems: string[] = [];
    for (const severity of ["critical", "warn"] as const) {
      const name = `ALERT_WEBHOOK_URL_${severity.toUpperCase()}`;
      const url = hooks[severity];
      if (url === undefined) {
        if (chainId === LIVE_CHAIN_ID) problems.push(`${name} is not set`);
        else note(`none for ${severity}`);
      } else if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol))
        problems.push(`${name} is not a URL`);
      else if (chainId === LIVE_CHAIN_ID && new URL(url).protocol !== "https:")
        problems.push(`${name} must be https`);
    }
    if (problems.length) throw new CheckFailure(problems.join("; "));
    return true;
  });
}

/** The settings have refused an address that is none. Nothing is sent: a check must not feign a sign of life. */
export function checkHeartbeat(check: SelfCheck, url: string | undefined): void {
  check.notice(
    url === undefined
      ? "no heartbeat: without HEARTBEAT_URL nobody outside hears of it when this service ends"
      : "HEARTBEAT_URL is set (nothing was sent)",
  );
}

/** An account that pays for transactions holds at least `least`. */
export function checkWallet(
  check: SelfCheck,
  /** `better`: what it should hold; less is said, not refused. */
  o: { what: string; client: PublicClient; address: Address; least: bigint; better?: bigint },
): Promise<true | undefined> {
  return check.part<true>(`${o.what} ${o.address}`, async (note) => {
    const eth = (wei: bigint) => `${(Number(wei) / 1e18).toFixed(4)} ETH`;
    const balance = await o.client.getBalance({ address: o.address });
    if (balance < o.least)
      throw new CheckFailure(`it holds ${eth(balance)} and needs ${eth(o.least)}`);
    note(eth(balance));
    if (o.better !== undefined && balance < o.better) note(`better ${eth(o.better)}`);
    return true as const;
  });
}

/** Runs a whole check and gives the exit code. One that hangs is a failure too: whoever waits for it must hear of it. */
export async function runCheck(
  service: string,
  run: (check: SelfCheck) => Promise<void>,
  opts: { write?: (line: string) => void; timeoutMs?: number } = {},
): Promise<0 | 1> {
  const check = new SelfCheck(service, opts.write);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    const ms = opts.timeoutMs ?? 50_000;
    timer = setTimeout(() => reject(new CheckFailure(`it did not end within ${ms / 1_000} s`)), ms);
  });
  try {
    await Promise.race([run(check), late]);
  } catch (e) {
    await check.part("the check itself", () => {
      throw e;
    });
  } finally {
    clearTimeout(timer);
  }
  return check.done();
}
