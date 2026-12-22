// Chain 4663 on this computer, without an RPC of it: an anvil node with that chain id. USDG, Permit2, the beacon and the stock
// tokens have their real runtime code at their real addresses (contracts/test/fixtures), in front of mocks that hold the
// state. The multisigs are Safes 1.4.1 of the real code. The feeds are mocks at the manifest's addresses.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Abi,
  type Address,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  type Hex,
  http,
  type PublicClient,
  pad,
  parseAbi,
  parseEther,
  stringToHex,
  toHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { type CompleteManifest, PINNED } from "../../launch/input.ts";

const CONTRACTS = join(import.meta.dir, "../../../contracts");
const FIXTURES = join(CONTRACTS, "test/fixtures");
const real = JSON.parse(readFileSync(join(FIXTURES, "chain-4663.runtime.json"), "utf8")) as Record<
  "usdg" | "beacon" | "stockToken",
  Hex
>;
const permit2 = readFileSync(join(FIXTURES, "permit2.runtime.hex"), "utf8").trim() as Hex;
export const REAL_CODE = { ...real, permit2 };
export const SAFE_CODE = JSON.parse(
  readFileSync(join(FIXTURES, "safe.runtime.json"), "utf8"),
) as Record<string, Hex>;
const SAFE = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762" as Address;
const SAFE_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99" as Address;
export const safeAbi = parseAbi([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
]);

/** ERC-1967: where a proxy keeps the address of its implementation. */
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** The beacon keeps the stock tokens' implementation in its slot 1. */
const BEACON_SLOT = toHex(1, { size: 32 });

type Built = { abi: Abi; bytecode: { object: Hex }; deployedBytecode: { object: Hex } };
export const built = (name: string, file = name): Built =>
  JSON.parse(readFileSync(join(CONTRACTS, `out/${file}.sol/${name}.json`), "utf8")) as Built;

type Multisig = { address: Address; owners: readonly Address[]; threshold: number };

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
export function asLiveChain(rpc: string, fate: (n: number) => Fate = () => "pass") {
  let count = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = await request.text();
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      const error = (message: string) =>
        Response.json({ jsonrpc: "2.0", id, error: { code: -32_000, message } });
      if (method.startsWith("anvil_")) return error("the method does not exist");
      const what = /^eth_send(Raw)?Transaction$/.test(method) ? fate(count++) : "pass";
      if (what === "refuse") return error("refused by the test");
      const headers = { "content-type": "application/json" };
      const answer = await fetch(rpc, { method: "POST", body, headers });
      return what === "lose" ? error("the answer is lost") : answer;
    },
  });
  return { rpc: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** An account of the node, to pay for the mocks. */
const OPERATOR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;

export type Local = Awaited<ReturnType<typeof startLocal4663>>;

export async function startLocal4663(port: number) {
  const rpc = `http://127.0.0.1:${port}`;
  const taken = await fetch(rpc, { method: "POST" }).then(
    () => true,
    () => false,
  );
  if (taken) throw new Error(`port ${port} is taken: another run may be using it`);
  const node = Bun.spawn(
    ["anvil", "--port", String(port), "--chain-id", "4663", "--auto-impersonate", "--silent"],
    { stdout: "ignore", stderr: "inherit" },
  );
  const chain = defineChain({
    id: 4663,
    name: "local 4663",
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
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }

  const receipt = async (hash: Hex) => {
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`transaction ${hash} failed`);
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
    return receipt(await wallet.writeContract({ address: to, abi, functionName, args }));
  };
  const create = async (name: string, args: readonly unknown[] = [], file = name) => {
    const { abi, bytecode } = built(name, file);
    const wallet = createWalletClient({ account: OPERATOR, chain, transport });
    const r = await receipt(await wallet.deployContract({ abi, bytecode: bytecode.object, args }));
    return r.contractAddress as Address;
  };
  const slot = (address: Address, index: Hex, value: Hex) =>
    test.setStorageAt({ address, index, value: pad(value, { size: 32 }) });

  /** A Safe as the factory makes it and a wallet sets it up, at an address of the test's choice. */
  const makeSafe = async ({ address, owners, threshold }: Multisig) => {
    await test.setCode({ address, bytecode: SAFE_CODE.proxy141 as Hex });
    await slot(address, zeroHash, SAFE);
    const none = zeroAddress;
    const setup = [owners, BigInt(threshold), none, "0x", SAFE_HANDLER, none, 0n, none];
    await send(address, safeAbi, "setup", setup);
    await test.setBalance({ address, value: parseEther("1") });
  };
  /** A Safe counts its transactions in its slot 5. */
  const setSafeNonce = (address: Address, n: number) =>
    slot(address, toHex(5, { size: 32 }), toHex(n));

  /** Puts everything that a deploy with this manifest needs on the chain. */
  const prepare = async (m: CompleteManifest, price8: bigint) => {
    await test.setCode({ address: PINNED.permit2.address, bytecode: REAL_CODE.permit2 });
    await test.setCode({ address: PINNED.usdg.address, bytecode: REAL_CODE.usdg });
    await slot(PINNED.usdg.address, IMPLEMENTATION_SLOT, await create("MockUSDG"));
    await test.setCode({ address: PINNED.beacon.address, bytecode: REAL_CODE.beacon });
    await slot(PINNED.beacon.address, BEACON_SLOT, await create("MockStockToken", [10n ** 18n]));

    const token = built("MockStockToken").abi;
    const tokens = new Set([
      PINNED.stockToken.address,
      ...Object.values(m.assets).map((a) => a.token),
    ]);
    for (const address of tokens) {
      await test.setCode({ address, bytecode: REAL_CODE.stockToken });
      await send(address, token, "setMultiplier", [10n ** 18n]);
    }
    const { timestamp } = await client.getBlock();
    const proxy = built("MockProxy").abi;
    for (const [ticker, { clFeed }] of Object.entries(m.assets)) {
      // The constructor's state is made by hand: the description, and an opening phase with one round.
      const made = await create("MockProxy", [8, ""]);
      await test.setCode({
        address: clFeed,
        bytecode: (await client.getCode({ address: made })) as Hex,
      });
      const name = `RH${ticker} / USD`;
      const short = stringToHex(name, { size: 31 }) + toHex(2 * name.length, { size: 1 }).slice(2);
      await slot(clFeed, zeroHash, short as Hex);
      await send(clFeed, proxy, "addPhase");
      await send(clFeed, proxy, "push", [price8, timestamp]);
    }
    await test.setCode({ address: SAFE, bytecode: SAFE_CODE.safeL2_141 as Hex });
    await test.setCode({ address: SAFE_HANDLER, bytecode: SAFE_CODE.handler141 as Hex });
    for (const multisig of Object.values(m.multisigs)) if (multisig) await makeSafe(multisig);
    for (const address of [m.deployer, m.clsr.stakingDeployer])
      await test.setBalance({ address, value: parseEther("10") });
  };

  return {
    rpc,
    client,
    test,
    send,
    create,
    prepare,
    makeSafe,
    setSafeNonce,
    stop: async () => {
      node.kill();
      await node.exited;
    },
  };
}
