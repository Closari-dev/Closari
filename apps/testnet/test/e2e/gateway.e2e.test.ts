// The gateway as it runs on the host (its own process) in front of a real anvil with Closari deployed. A visitor with
// a fresh key and nothing else gets test money, trades, sells and deposits, all through the gateway. Then the same
// visitor turns hostile: what would work on the bare anvil is shown to work there, and is refused at the gateway.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { housePoolAbi, lMSRMarketAbi, marketFactoryAbi } from "@closari/core";
import {
  acct,
  type Chain,
  deployLocal,
  placePermit2,
  startAnvil,
  tickerTokens,
} from "@closari/keeper/anvil";
import { discoverAll, KNOWN_ACCOUNTS, type ServiceContracts } from "@closari/service";
import {
  type Address,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  maxUint256,
  parseAbi,
  parseSignature,
  zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

const ANVIL_PORT = Number(process.env.TESTNET_E2E_RPC_PORT ?? 18_608);
const GATEWAY_PORT = ANVIL_PORT + 1;
const GATEWAY = `http://127.0.0.1:${GATEWAY_PORT}`;
/** Wed 2026-11-25 07:00 ET: the day's markets can be listed and traded. */
const T0 = 1_795_608_000;
const DAY = 20_782;
const SHARE = 1_000_000n;
const VISITOR_IP = "203.0.113.77";
const MAIN = join(import.meta.dir, "..", "..", "src", "main.ts");

const usdgAbi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function setPaused(bool v)",
  "function paused() view returns (bool)",
  "function mint(address to, uint256 amount)",
]);
const permitAbi = parseAbi([
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function nonces(address) view returns (uint256)",
  "function name() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
]);

const faucetKey = generatePrivateKey();
const visitor = privateKeyToAccount(generatePrivateKey());
const transport = http(`${GATEWAY}/rpc`, {
  batch: { batchSize: 20 },
  retryCount: 0,
  fetchOptions: { headers: { "x-real-ip": VISITOR_IP } },
});
const seen = createPublicClient({ chain: foundry, transport, pollingInterval: 300 });
const wallet = createWalletClient({ account: visitor, chain: foundry, transport });

let chain: Chain;
let c: ServiceContracts;
let market: Address;
let feed: Address;
let gateway: ReturnType<typeof Bun.spawn>;
let output = "";
const dir = mkdtempSync(join(tmpdir(), "closari-testnet-e2e-"));

/** As the site sends it: simulate, estimate, 25% more gas (an estimate for a buy can fall short), wait. */
const write = async (address: Address, abi: unknown, functionName: string, args: unknown[]) => {
  const call = { account: visitor, address, abi, functionName, args } as never;
  await seen.simulateContract(call);
  const gas = ((await seen.estimateContractGas(call)) * 5n) / 4n;
  const hash = await wallet.writeContract({ ...(call as object), gas } as never);
  const r = await seen.waitForTransactionReceipt({ hash, timeout: 30_000 });
  expect([functionName, r.status]).toEqual([functionName, "success"]);
};
const read = <T>(address: Address, abi: unknown, functionName: string, args: unknown[] = []) =>
  seen.readContract({ address, abi, functionName, args } as never) as Promise<T>;
const askFaucet = async (address: Address, ip = VISITOR_IP) => {
  const r = await fetch(`${GATEWAY}/faucet`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
    body: JSON.stringify({ address }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const raw = async (method: string, params: unknown[]) => {
  const r = await fetch(`${GATEWAY}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "203.0.113.78" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await r.json()) as { result?: unknown; error?: { code: number; message: string } };
};

beforeAll(async () => {
  chain = await startAnvil(ANVIL_PORT, T0);
  await chain.at(T0 + 1);
  const factory = await deployLocal(chain.rpc, ["NVDA"]);
  await placePermit2(chain.test);
  c = await discoverAll(chain.client, factory);
  const token = (await tickerTokens(chain.client, c.allowList)).NVDA as Address;
  const list = await chain.client.readContract({
    address: factory,
    abi: marketFactoryAbi,
    functionName: "marketsOf",
    args: [token, DAY],
  });
  market = list.find((m) => m !== zeroAddress) as Address;
  feed = token;
  await chain.test.setBalance({
    address: privateKeyToAccount(faucetKey).address,
    value: 10n ** 21n,
  });
  // As on the host: blocks come with the clock, not with each transaction.
  await chain.test.setIntervalMining({ interval: 1 });

  // A gateway left over from another run would answer in this one's place.
  const busy = await fetch(`${GATEWAY}/healthz`).then(
    () => true,
    () => false,
  );
  if (busy) throw new Error(`port ${GATEWAY_PORT} already answers`);
  // This Bun itself, not a wrapper on the path: stopping a wrapper would leave the gateway running.
  gateway = Bun.spawn([process.execPath, "run", MAIN], {
    env: {
      ...process.env,
      RPC_URL: chain.rpc,
      FACTORY_ADDRESS: factory,
      TESTNET_PORT: String(GATEWAY_PORT),
      SITE_ORIGINS: "https://site.example",
      FAUCET_PRIVATE_KEY: faucetKey,
      FAUCET_STATE_FILE: join(dir, "faucet.json"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  for (const s of [gateway.stdout, gateway.stderr] as ReadableStream<Uint8Array>[])
    void (async () => {
      const d = new TextDecoder();
      for await (const part of s) output += d.decode(part);
    })();
  for (let i = 0; !output.includes("testnet gateway started"); i++) {
    if (i > 200 || gateway.exitCode !== null)
      throw new Error(`the gateway did not start\n${output}`);
    await Bun.sleep(100);
  }
}, 600_000);

afterAll(async () => {
  gateway?.kill();
  await gateway?.exited;
  await chain?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("a visitor with a fresh key", () => {
  test("finds the test network", async () => {
    expect(await seen.getChainId()).toBe(31_337);
    expect((await raw("web3_clientVersion", [])).result).toBe("Closari test network");
    expect(await seen.getBalance({ address: visitor.address })).toBe(0n);
  });

  test("gets test money once", async () => {
    const r = await askFaucet(visitor.address);
    expect(r.status).toBe(200);
    for (const hash of [r.body.ethTx, r.body.usdgTx] as Hex[]) {
      const done = await seen.waitForTransactionReceipt({ hash, timeout: 30_000 });
      expect(done.status).toBe("success");
    }
    expect(await seen.getBalance({ address: visitor.address })).toBe(50_000_000_000_000_000n);
    expect(await read<bigint>(c.usdg, usdgAbi, "balanceOf", [visitor.address])).toBe(
      1_000_000_000n,
    );
    for (const again of [
      await askFaucet(visitor.address, "203.0.113.99"),
      await askFaucet(privateKeyToAccount(generatePrivateKey()).address),
    ]) {
      expect(again.status).toBe(429);
      expect((again.body.error as { code: string }).code).toBe("ALREADY");
    }
  });

  test("buys and sells; the pool takes no deposit from a visitor", async () => {
    const deadline = 2n ** 63n;
    await write(c.usdg, usdgAbi, "approve", [market, maxUint256]);
    await write(market, lMSRMarketAbi, "buy", [1, 10n * SHARE, maxUint256, deadline, zeroAddress]);
    expect(await read<bigint>(market, lMSRMarketAbi, "shares", [visitor.address, 1])).toBe(
      10n * SHARE,
    );
    await write(market, lMSRMarketAbi, "sell", [1, 4n * SHARE, 0n, deadline, zeroAddress]);
    expect(await read<bigint>(market, lMSRMarketAbi, "shares", [visitor.address, 1])).toBe(
      6n * SHARE,
    );
    await write(c.usdg, usdgAbi, "approve", [c.pool, 100_000_000n]);
    // Without CLOSARI_LOCAL_PROFILE=launch the pool is deployed closed, as on the real chain before its setup.
    await expect(
      write(c.pool, housePoolAbi, "deposit", [100_000_000n, visitor.address, 0n]),
    ).rejects.toThrow("NotDepositor");
    expect(await read<bigint>(c.pool, permitAbi, "balanceOf", [visitor.address])).toBe(0n);
  }, 120_000);

  test("reads the events of the chain", async () => {
    const logs = await seen.getLogs({ address: c.pool, fromBlock: 0n, toBlock: "latest" });
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe("a hostile visitor", () => {
  const sign = async (
    over: Record<string, unknown>,
    by = visitor as { signTransaction: unknown },
  ) =>
    (by.signTransaction as (t: unknown) => Promise<Hex>)({
      type: "eip1559",
      chainId: 31_337,
      nonce: await seen.getTransactionCount({ address: visitor.address, blockTag: "pending" }),
      gas: 300_000n,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 1n,
      ...over,
    });
  const refusedSend = async (tx: Hex) => {
    const r = await raw("eth_sendRawTransaction", [tx]);
    expect([r.error?.code, r.result]).toEqual([-32003, undefined]);
  };

  test("cannot use the stand-ins' switches, which obey anybody on the bare node", async () => {
    const pause = {
      address: c.usdg,
      abi: usdgAbi,
      functionName: "setPaused",
      args: [true],
    } as const;
    await chain.client.simulateContract({ ...pause, account: visitor.address });
    await refusedSend(await sign({ to: c.usdg, data: encodeFunctionData(pause) }));
    const mint = encodeFunctionData({
      abi: usdgAbi,
      functionName: "mint",
      args: [visitor.address, 1n],
    });
    await refusedSend(await sign({ to: c.usdg, data: mint }));
    // The stock token behind the view, which the contracts call the token.
    const multiplier = parseAbi([
      "function token() view returns (address)",
      "function updateMultiplier(uint256 m)",
    ]);
    const stock = await read<Address>(feed, multiplier, "token");
    await chain.client.simulateContract({
      address: stock,
      abi: multiplier,
      functionName: "updateMultiplier",
      args: [1n],
      account: visitor.address,
    });
    await refusedSend(
      await sign({
        to: stock,
        data: encodeFunctionData({ abi: multiplier, functionName: "updateMultiplier", args: [1n] }),
      }),
    );
    expect(await read<boolean>(c.usdg, usdgAbi, "paused")).toBe(false);
  });

  test("cannot take account 0's pool shares with a permit signed by its public key", async () => {
    const owner = acct(0);
    const at = { address: c.pool, abi: permitAbi } as const;
    const [name, nonce, before] = await Promise.all([
      chain.client.readContract({ ...at, functionName: "name" }),
      chain.client.readContract({ ...at, functionName: "nonces", args: [owner.address] }),
      chain.client.readContract({ ...at, functionName: "balanceOf", args: [owner.address] }),
    ]);
    expect(before).toBeGreaterThan(0n);
    const signature = parseSignature(
      await owner.signTypedData({
        domain: { name, version: "1", chainId: 31_337, verifyingContract: c.pool },
        types: {
          Permit: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
            { name: "value", type: "uint256" },
            { name: "nonce", type: "uint256" },
            { name: "deadline", type: "uint256" },
          ],
        },
        primaryType: "Permit",
        message: {
          owner: owner.address,
          spender: visitor.address,
          value: before,
          nonce,
          deadline: 2n ** 63n,
        },
      }),
    );
    const permit = {
      ...at,
      functionName: "permit",
      args: [
        owner.address,
        visitor.address,
        before,
        2n ** 63n,
        27 + signature.yParity,
        signature.r,
        signature.s,
      ],
    } as const;
    // The bare node would take it from anybody.
    await chain.client.simulateContract({ ...permit, account: visitor.address });
    await refusedSend(await sign({ to: c.pool, data: encodeFunctionData(permit) }));
  });

  test("cannot send as a public account, deploy a contract or delegate its account", async () => {
    for (const i of [0, 1, 2, 4, 7])
      await refusedSend(await sign({ to: visitor.address, value: 1n, nonce: 9_999 }, acct(i)));
    await refusedSend(await sign({ data: "0x6001600055" }));
    await refusedSend(
      await sign({
        to: "0x4e59b44847b379578588920cA78FbF26c0B4956C",
        data: `0x${"00".repeat(40)}`,
      }),
    );
    const auth = await visitor.signAuthorization({
      address: c.pool,
      chainId: 31_337,
      nonce: await seen.getTransactionCount({ address: visitor.address }),
    });
    await refusedSend(
      await sign({ type: "eip7702", to: visitor.address, authorizationList: [auth] }),
    );
    expect(await seen.getCode({ address: visitor.address })).toBeUndefined();
  });

  test("cannot reach anvil's own methods, and a costly read ends", async () => {
    for (const [m, p] of [
      ["anvil_setBalance", [visitor.address, "0xffffffffffffffffffff"]],
      ["anvil_impersonateAccount", [KNOWN_ACCOUNTS[0]]],
      ["evm_mine", []],
      ["eth_sendTransaction", [{ from: KNOWN_ACCOUNTS[0], to: visitor.address, value: "0x1" }]],
    ] as [string, unknown[]][])
      expect((await raw(m, p)).error?.code).toBe(-32601);
    const loop = [{ data: "0x5b600056", gas: "0x2540be400" }, "latest"];
    expect((await raw("eth_call", loop)).error?.code).toBe(-32602);
    const started = Date.now();
    await raw("eth_call", [{ to: c.factory, data: "0x12345678", gas: "0x2540be400" }, "latest"]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("learns nothing: no key, node address or client address in the log", () => {
    expect(output).toContain("test money sent");
    for (const s of [faucetKey.slice(2), String(ANVIL_PORT), VISITOR_IP, "203.0.113.99"])
      expect(output).not.toContain(s);
  });
});
