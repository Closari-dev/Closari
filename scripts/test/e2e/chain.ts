// Base on this computer, without an RPC of it: an anvil node with that chain id. USDC, Permit2 and Coinbase's registry have
// their real runtime code at their real addresses (contracts/test/fixtures), USDC in front of a mock that holds the state. The
// multisigs are Safes, made by the real factories as Safe's app makes them. The feeds are mocks at the manifest's addresses.
//
// The stock tokens and their factory are a part of Base's software, which anvil does not have. At first the tokens have only
// their real single byte of code, which is all that a deploy looks at. `mockStocks` then puts mocks in their places.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Abi,
  type Address,
  concat,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  type PublicClient,
  pad,
  parseAbi,
  parseEther,
  stringToHex,
  TransactionReceiptNotFoundError,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { TRANSACTION_GAS } from "../../launch/chain.ts";
import { copyLines } from "../../launch/forge.ts";
import { type CompleteManifest, PINNED } from "../../launch/input.ts";
import {
  encodings,
  MULTI_SENDS,
  readSafe,
  SAFE_VERSIONS,
  type SafeVersion,
} from "../../launch/safe-tx.ts";
import type { Transaction } from "../../launch/words.ts";

const CONTRACTS = join(import.meta.dir, "../../../contracts");
const FIXTURES = join(CONTRACTS, "test/fixtures");
export const REAL_CODE = JSON.parse(
  readFileSync(join(FIXTURES, "chain-8453.runtime.json"), "utf8"),
) as Record<"usdg" | "permit2" | "oracleRegistry" | "stockToken", Hex>;
export const SAFE_CODE = JSON.parse(
  readFileSync(join(FIXTURES, "safe.runtime.json"), "utf8"),
) as Record<string, Hex>;
/** Safe's contracts by version, at their addresses on 8453 (contracts/config/chain.8453.json pins their code). */
const SAFES = {
  "1.3.0": {
    factory: ["0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2", "factory130"],
    safe: ["0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552", "safe130"],
    safeL2: ["0x3E5c63644E683549055b9Be8653de26E0B4CD36E", "safeL2_130"],
    handler: ["0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4", "handler130"],
  },
  "1.4.1": {
    factory: ["0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", "factory141"],
    safe: ["0x41675C099F32341bf84BFc5382aF534df5C7461a", "safe141"],
    safeL2: ["0x29fcB43b46531BcA003ddC8FCB67FFE91900C762", "safeL2_141"],
    handler: ["0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99", "handler141"],
    l2Setup: ["0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54", "l2Setup141"],
  },
  "1.5.0": {
    factory: ["0x14F2982D601c9458F93bd70B218933A6f8165e7b", "factory150"],
    safe: ["0xFf51A5898e281Db6DfC7855790607438dF2ca44b", "safe150"],
    safeL2: ["0xEdd160fEBBD92E350D4D398fb636302fccd67C7e", "safeL2_150"],
    handler: ["0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4", "handler150"],
    l2Setup: ["0x900C7589200010D6C6eCaaE5B06EBe653bc2D82a", "l2Setup150"],
  },
} as const satisfies Record<SafeVersion, Record<string, readonly [Address, string]>>;
export const safeAbi = parseAbi([
  "function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)",
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function setupToL2(address l2Singleton)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function approveHash(bytes32 hash)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)",
  "function nonce() view returns (uint256)",
  "function isModuleEnabled(address module) view returns (bool)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
]);
/** Nobody's account. */
const SENTINEL_ADMIN = `0x${"ad".repeat(20)}` as Address;
/** Where the app sends a payment of 0: its mark. */
const APP_MARK = "0x5afe7A11E7000000000000000000000000000000" as Address;

/** Where USDC's proxy, which is older than ERC-1967, keeps the address of its implementation. */
const IMPLEMENTATION_SLOT = "0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3";
/** And its admin, who gets no answer to a call: with none set, that would be everybody who asks without an account. */
const ADMIN_SLOT = "0x10d6a54a4754c8869d6886b5f5d7fbfa5b4522237ea5c60d11bc4e7a1ff9390b";

/** What a stock token answers, as it was read on the chain. */
export type StockValues = {
  token: Address;
  symbol: string;
  uiMultiplier: bigint;
  newUIMultiplier: bigint;
  effectiveAt: bigint;
};
/** A text of up to 31 bytes as Solidity stores it. */
const shortText = (text: string): Hex =>
  `${stringToHex(text, { size: 31 })}${toHex(2 * text.length, { size: 1 }).slice(2)}` as Hex;

type Built = { abi: Abi; bytecode: { object: Hex }; deployedBytecode: { object: Hex } };
export const built = (name: string, file = name): Built =>
  JSON.parse(readFileSync(join(CONTRACTS, `out/${file}.sol/${name}.json`), "utf8")) as Built;

export type Multisig = { address: Address; owners: readonly Address[]; threshold: number };

/** What happens to the transaction number `n` that goes through the server, counted from 0. */
type Fate =
  /** It reaches the node, and the answer comes back. */
  | "pass"
  /** The node never sees it. */
  | "refuse"
  /** It reaches the node, and its answer is lost on the way. */
  | "lose";
/**
 * The node behind a server that does not know anvil's own methods: to the launch tools it is the live chain. `fate` decides
 * what happens to each transaction.
 */
export function asLiveChain(
  rpc: string,
  fate: (n: number) => Fate = () => "pass",
  /** Another node's answer in place of this one's, for a request that it wants to take over; null passes it on. */
  other: (method: string, params: unknown[]) => Promise<unknown> | null = () => null,
) {
  let count = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = await request.text();
      const {
        id,
        method,
        params = [],
      } = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
      const error = (message: string) =>
        Response.json({ jsonrpc: "2.0", id, error: { code: -32_000, message } });
      if (method.startsWith("anvil_")) return error("the method does not exist");
      const instead = other(method, params);
      if (instead)
        return instead.then(
          (result) => Response.json({ jsonrpc: "2.0", id, result }),
          (e: Error) => error(e.message),
        );
      const what = /^eth_send(Raw)?Transaction$/.test(method) ? fate(count++) : "pass";
      if (what === "refuse") return error("refused by the test");
      const headers = { "content-type": "application/json" };
      const answer = await fetch(rpc, { method: "POST", body, headers });
      return what === "lose" ? error("the answer is lost") : answer;
    },
  });
  return { rpc: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** The node behind a provider that refuses one method, alone or in a batch. */
export function without(rpc: string, refused: string) {
  type Call = { id: unknown; method: string };
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const parsed = (await request.json()) as Call | Call[];
      const headers = { "content-type": "application/json" };
      const answer = async (call: Call) => {
        const error = { code: -32_000, message: `${refused} is refused` };
        if (call.method === refused) return { jsonrpc: "2.0", id: call.id, error };
        return (await fetch(rpc, { method: "POST", body: JSON.stringify(call), headers })).json();
      };
      return Response.json(
        Array.isArray(parsed) ? await Promise.all(parsed.map(answer)) : await answer(parsed),
      );
    },
  });
  return { rpc: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** The node behind a connection that breaks after `count` transactions, and stays broken for every later one. */
export function cutAfter(rpc: string, count: number) {
  let sent = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const body = await request.text();
      const { method } = JSON.parse(body) as { method?: string };
      if (/^eth_send(Raw)?Transaction$/.test(method ?? "") && sent++ >= count)
        return new Response("the connection broke", { status: 503 });
      const headers = { "content-type": "application/json" };
      return fetch(rpc, { method: "POST", body, headers });
    },
  });
  return { rpc: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/**
 * The node behind a limit like that of Base's public node: so many requests in a second, and each one above that is refused, in
 * the middle of a list too, with the answers that were seen there on 2026-12-26.
 */
export function limited(rpc: string, perSecond: number) {
  type Call = { id: unknown };
  const error = { code: -32_007, message: `${perSecond}/second request limit reached` };
  let recent: number[] = [];
  let refused = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    fetch: async (request) => {
      const parsed = (await request.json()) as Call | Call[];
      const now = Date.now();
      recent = recent.filter((at) => at > now - 1_000);
      const headers = { "content-type": "application/json" };
      const passes = [parsed].flat().map(() => {
        const has = recent.length < perSecond;
        if (has) recent.push(now);
        else refused++;
        return has;
      });
      const pass = async (body: unknown) =>
        (await fetch(rpc, { method: "POST", body: JSON.stringify(body), headers })).json();
      if (!Array.isArray(parsed))
        return passes[0]
          ? Response.json(await pass(parsed))
          : Response.json(error, { status: 429 });
      const good = parsed.filter((_, i) => passes[i]);
      const bad = parsed.filter((_, i) => !passes[i]);
      const answers = good.length ? ((await pass(good)) as unknown[]) : [];
      return Response.json([...answers, ...bad.map(({ id }) => ({ jsonrpc: "2.0", id, error }))]);
    },
  });
  return {
    rpc: `http://127.0.0.1:${server.port}`,
    refused: () => refused,
    stop: () => server.stop(true),
  };
}

/** A copy of a live chain reads state from far away while it mines, which takes seconds and not minutes. */
const RECEIPT_LIMIT_MS = 60_000;
const notYet = (e: unknown): null => {
  if (e instanceof TransactionReceiptNotFoundError) return null;
  throw e;
};

/** An account of the node, to pay for the mocks. */
const OPERATOR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;

/**
 * What a transaction gets on top of the node's estimate. A market writes its averages once a second and a checkpoint at 8:30
 * ET, so the same trade can need 37% more in the next block than in the one of the estimate: 193,131 and 265,046 gas in the
 * audit of 2026-12-23 (L-4, L-9). A share of the estimate alone is too little for a small one.
 */
export function withMargin(estimate: bigint): bigint {
  const gas = (estimate * 5n) / 4n + 80_000n;
  // Anvil would take it, and Base does not.
  if (gas > TRANSACTION_GAS)
    throw new Error(`a transaction needs ${gas} gas, and Base takes ${TRANSACTION_GAS} at most`);
  return gas;
}

export type Local = Awaited<ReturnType<typeof startLocalBase>>;

/** With `fork` the node starts as a copy of another chain at its newest block, and only reads from it. */
export async function startLocalBase(
  port: number,
  fork?: { url: string; print: (line: string) => void },
) {
  const rpc = `http://127.0.0.1:${port}`;
  const taken = await fetch(rpc, { method: "POST" }).then(
    () => true,
    () => false,
  );
  if (taken) throw new Error(`port ${port} is taken: another run may be using it`);
  const args = ["--port", String(port), "--chain-id", "8453", "--auto-impersonate", "--silent"];
  if (fork)
    args.push(
      ...["--fork-url", fork.url, "--no-storage-caching", "--gas-limit", "40000000"],
      ...["--retries", "10", "--fork-retry-backoff", "1000", "--timeout", "60000"],
    );
  const node = Bun.spawn(["anvil", ...args], {
    stdout: "ignore",
    stderr: fork ? "pipe" : "inherit",
  });
  if (fork && node.stderr) void copyLines(node.stderr, fork.url, fork.print);
  const chain = defineChain({
    id: 8453,
    name: "local Base",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const transport = http(rpc);
  const client = createPublicClient({ chain, transport, pollingInterval: 50 }) as PublicClient;
  const test = createTestClient({ chain, mode: "anvil", transport });
  for (let i = 0; ; i++) {
    try {
      await client.getChainId();
      break;
    } catch (e) {
      if (i > (fork ? 600 : 100) || node.exitCode !== null) throw e;
      await Bun.sleep(100);
    }
  }

  /**
   * Asks for the receipt until it is there. viem's own wait asks once, and then again only when a new block appears: on a node
   * that mines only when a transaction comes, no block follows, and a receipt that was a moment late is never seen. Four of
   * seven rehearsals on a copy of the live chain stopped at that.
   */
  const receiptOf = async (hash: Hex) => {
    const until = Date.now() + RECEIPT_LIMIT_MS;
    let r = await client.getTransactionReceipt({ hash }).catch(notYet);
    while (!r) {
      if (Date.now() > until) throw new Error(await whyMissing(hash));
      await Bun.sleep(100);
      r = await client.getTransactionReceipt({ hash }).catch(notYet);
    }
    return r;
  };
  /** The receipt of a transaction that has to succeed. */
  const receipt = async (hash: Hex) => {
    const r = await receiptOf(hash);
    if (r.status !== "success") {
      const { gas } = await client.getTransaction({ hash });
      const empty = r.gasUsed * 100n >= gas * 98n ? `: it ran out of its ${gas} gas` : "";
      throw new Error(`transaction ${hash} failed${empty}`);
    }
    return r;
  };
  /** Sends a call from any account; the node needs no key. */
  const send = async (
    to: Address,
    abi: Abi,
    functionName: string,
    args: readonly unknown[] = [],
    from: Address = OPERATOR,
  ) => {
    const wallet = createWalletClient({ account: from, chain, transport });
    const call = { address: to, abi, functionName, args };
    const gas = withMargin(await client.estimateContractGas({ ...call, account: from }));
    return receipt(await wallet.writeContract({ ...call, gas }));
  };
  const create = async (name: string, args: readonly unknown[] = [], file = name) => {
    const { abi, bytecode } = built(name, file);
    const wallet = createWalletClient({ account: OPERATOR, chain, transport });
    const code = { abi, bytecode: bytecode.object, args };
    const data = encodeDeployData(code);
    const gas = withMargin(await client.estimateGas({ account: OPERATOR, data }));
    const r = await receipt(await wallet.deployContract({ ...code, gas }));
    return getAddress(r.contractAddress as Address);
  };
  /** The salt of the Safes made here: the same on every node. A copy can have Safes of these owners, so it starts anywhere. */
  let salt = fork ? BigInt(Math.floor(Math.random() * 2 ** 48)) : 0n;
  /** What the node knows of a transaction that it does not mine. */
  const whyMissing = async (hash: Hex): Promise<string> => {
    const tx = await client.getTransaction({ hash }).catch(() => null);
    const pool = await test.getTxpoolStatus();
    const block = await client.getBlock();
    const lines = [
      `transaction ${hash} has no receipt after ${RECEIPT_LIMIT_MS / 1_000} s`,
      `the pool has ${pool.pending} pending and ${pool.queued} queued transactions`,
      `block ${block.number} of ${block.timestamp}, base fee ${block.baseFeePerGas}`,
    ];
    if (!tx) return [...lines, "the node does not know the transaction"].join("; ");
    const nonce = (blockTag: "latest" | "pending") =>
      client.getTransactionCount({ address: tx.from, blockTag });
    return [
      ...lines,
      `it has the nonce ${tx.nonce}, and its sender ${tx.from} is at ${await nonce("latest")}, pending ${await nonce("pending")}`,
      `it offers ${tx.maxFeePerGas ?? tx.gasPrice} for each of ${tx.gas} gas`,
    ].join("; ");
  };
  const slot = (address: Address, index: Hex, value: Hex) =>
    test.setStorageAt({ address, index, value: pad(value, { size: 32 }) });

  /** Puts Safe's own contracts on the chain. */
  const installSafes = async () => {
    for (const contracts of Object.values(SAFES))
      for (const [address, name] of Object.values(contracts))
        await test.setCode({ address, bytecode: SAFE_CODE[name] as Hex });
    for (const version of SAFE_VERSIONS)
      await test.setCode({
        address: MULTI_SENDS[version][0].address,
        bytecode: SAFE_CODE[`multiSend${version.replaceAll(".", "")}`] as Hex,
      });
  };
  /** A call with ready data, from an account of the node: anybody's. */
  const sendRaw = async (to: Address, data: Hex) => {
    const wallet = createWalletClient({ account: OPERATOR, chain, transport });
    const gas = withMargin(await client.estimateGas({ account: OPERATOR, to, data }));
    return receipt(await wallet.sendTransaction({ to, data, gas }));
  };
  const usdgOf = (account: Address) =>
    client.readContract({
      address: PINNED.usdg.address,
      abi: parseAbi(["function balanceOf(address account) view returns (uint256)"]),
      functionName: "balanceOf",
      args: [account],
    });
  /** Calls a factory as Safe's app does, or with other code in the setup. Returns the new Safe. */
  const makeSafe = async (
    { owners, threshold }: Omit<Multisig, "address">,
    {
      version = "1.5.0" as SafeVersion,
      /** The app's way on chains on which it keeps one address for all networks. */
      multichain = true,
      to = undefined as Address | undefined,
      data = undefined as Hex | undefined,
    } = {},
  ): Promise<Address> => {
    const v = SAFES[version];
    const l2Setup = multichain && "l2Setup" in v ? v.l2Setup[0] : undefined;
    const run = to ?? l2Setup ?? zeroAddress;
    const code =
      data ??
      (l2Setup
        ? encodeFunctionData({ abi: safeAbi, functionName: "setupToL2", args: [v.safeL2[0]] })
        : "0x");
    const none = zeroAddress;
    const initializer = encodeFunctionData({
      abi: safeAbi,
      functionName: "setup",
      args: [[...owners], BigInt(threshold), run, code, v.handler[0], none, 0n, APP_MARK],
    });
    return fromFactory(v.factory[0], l2Setup ? v.safe[0] : v.safeL2[0], initializer);
  };
  const fromFactory = async (factory: Address, singleton: Address, initializer: Hex) => {
    const args = [singleton, initializer, ++salt] as const;
    const { result } = await client.simulateContract({
      account: OPERATOR,
      address: factory,
      abi: safeAbi,
      functionName: "createProxyWithNonce",
      args,
    });
    await send(factory, safeAbi as Abi, "createProxyWithNonce", args);
    await test.setBalance({ address: result, value: parseEther("1") });
    return result;
  };
  /** A Safe 1.5.0 whose maker gave the factory a contract of their own, RiggedSafe, which hid a module. */
  const makeRiggedSafe = (
    { owners, threshold }: Omit<Multisig, "address">,
    rigged: Address,
    module: Address,
  ) => {
    const v = SAFES["1.5.0"];
    const none = zeroAddress;
    const setup = encodeFunctionData({
      abi: safeAbi,
      functionName: "setup",
      args: [[...owners], BigInt(threshold), none, "0x", v.handler[0], none, 0n, none],
    });
    const initializer = encodeFunctionData({
      abi: built("RiggedSafe").abi,
      functionName: "rig",
      args: [v.safeL2[0], module, setup],
    });
    return fromFactory(v.factory[0], rigged, initializer);
  };
  /**
   * A transaction of a Safe with enough owners' approvals, sent by anybody: the way of real signers, without their keys. An
   * owner approves the hash on the chain, and the signature then only names that owner.
   */
  const execSafe = async (
    { address, owners, threshold }: Multisig,
    to: Address,
    data: Hex,
    operation: 0 | 1 = 0,
  ) => {
    const read = { address, abi: safeAbi } as const;
    const nonce = await client.readContract({ ...read, functionName: "nonce" });
    const none = zeroAddress;
    const tx = [to, 0n, data, operation, 0n, 0n, 0n, none, none] as const;
    const hash = await client.readContract({
      ...read,
      functionName: "getTransactionHash",
      args: [...tx, nonce],
    });
    const signers = [...owners]
      .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
      .slice(0, threshold);
    for (const signer of signers) {
      await test.setBalance({ address: signer, value: parseEther("1") });
      await send(address, safeAbi as Abi, "approveHash", [hash], signer);
    }
    const signatures = concat(signers.map((a) => concat([pad(a), pad("0x00"), "0x01"])));
    return send(address, safeAbi as Abi, "execTransaction", [...tx, signatures]);
  };
  /**
   * The calls of a file as the app sends them. `shown` is what launch:read has said: the hash that the Safe's own contract
   * gives this transaction has to be in it.
   */
  const execFile = async (safe: Multisig, calls: readonly Transaction[], shown: string) => {
    const { nonce, version } = await readSafe(client, safe.address);
    const { to, data, operation } = encodings(calls, version)[0].tx;
    const none = zeroAddress;
    const hash = await client.readContract({
      ...{ address: safe.address, abi: safeAbi, functionName: "getTransactionHash" },
      args: [to, 0n, data, operation, 0n, 0n, 0n, none, none, nonce],
    });
    if (!shown.includes(`safeTxHash      ${hash}`))
      throw new Error(
        `the Safe ${safe.address} gives this transaction the hash ${hash}, and nobody was told that`,
      );
    return execSafe(safe, to, data, operation);
  };
  /** A Safe counts its transactions in its slot 5. */
  const setSafeNonce = (address: Address, n: number) =>
    slot(address, toHex(5, { size: 32 }), toHex(n));

  /**
   * Puts mocks in the places of the stock tokens and of their factory, with these answers. Everything that reads a token after
   * this reads a mock; Coinbase's registry stays what it is, and asks the mock for the multiplier as it asks the real token.
   */
  const mockStocks = async (stocks: readonly StockValues[]) => {
    const copyCode = async (name: string, args: readonly unknown[], to: Address) => {
      const made = await create(name, args, "MockB20");
      await test.setCode({
        address: to,
        bytecode: (await client.getCode({ address: made })) as Hex,
      });
    };
    await copyCode("MockB20Factory", [], PINNED.b20Factory);
    for (const { token, symbol, uiMultiplier, newUIMultiplier, effectiveAt } of stocks) {
      await copyCode("MockB20", [symbol, uiMultiplier], token);
      const isAhead = newUIMultiplier !== uiMultiplier;
      const words = [uiMultiplier, isAhead ? newUIMultiplier : 0n, isAhead ? effectiveAt : 0n];
      for (const [i, word] of words.entries())
        await slot(token, toHex(i, { size: 32 }), toHex(word, { size: 32 }));
      await slot(token, toHex(words.length, { size: 32 }), shortText(symbol));
      const factory = built("MockB20Factory", "MockB20").abi;
      await send(PINNED.b20Factory, factory, "setInitialized", [token, true]);
      const said = await Promise.all(
        ["symbol", "uiMultiplier", "newUIMultiplier"].map((functionName) =>
          client.readContract({ address: token, abi: built("MockB20").abi, functionName }),
        ),
      );
      if (said.join() !== [symbol, uiMultiplier, newUIMultiplier].join())
        throw new Error(`the mock of ${symbol} answers ${said.join()}`);
    }
  };

  /** Puts everything that a deploy with this manifest needs on the chain. */
  const prepare = async (m: CompleteManifest, price8: bigint) => {
    await test.setCode({ address: PINNED.permit2.address, bytecode: REAL_CODE.permit2 });
    await test.setCode({ address: PINNED.usdg.address, bytecode: REAL_CODE.usdg });
    await slot(PINNED.usdg.address, IMPLEMENTATION_SLOT, await create("MockUSDG"));
    await slot(PINNED.usdg.address, ADMIN_SLOT, SENTINEL_ADMIN);
    await test.setCode({
      address: PINNED.oracleRegistry.address,
      bytecode: REAL_CODE.oracleRegistry,
    });
    const tokens = new Set([
      PINNED.stockToken.address,
      ...Object.values(m.assets).map((a) => a.token),
    ]);
    for (const address of tokens) await test.setCode({ address, bytecode: REAL_CODE.stockToken });
    const { timestamp } = await client.getBlock();
    const proxy = built("MockProxy").abi;
    for (const [ticker, { clFeed }] of Object.entries(m.assets)) {
      // The constructor's state is made by hand: the description, and an opening phase with one round.
      const made = await create("MockProxy", [8, ""]);
      await test.setCode({
        address: clFeed,
        bytecode: (await client.getCode({ address: made })) as Hex,
      });
      await slot(clFeed, zeroHash, shortText(`Coinbase ${ticker} / USD`));
      await send(clFeed, proxy, "addPhase");
      await send(clFeed, proxy, "push", [price8, timestamp]);
    }
    for (const address of [m.deployer, m.clsr.stakingDeployer])
      await test.setBalance({ address, value: parseEther("10") });
  };

  return {
    rpc,
    client,
    test,
    send,
    create,
    mockStocks,
    prepare,
    sendRaw,
    receiptOf,
    usdgOf,
    installSafes,
    makeSafe,
    makeRiggedSafe,
    execSafe,
    execFile,
    setSafeNonce,
    stop: async () => {
      node.kill();
      await node.exited;
    },
  };
}
