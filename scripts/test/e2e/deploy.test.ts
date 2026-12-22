// The deploy as an operator runs it, against a local node with chain id 4663: `bun run launch:deploy` in this process, forge
// scripts unchanged, forge's own linking and broadcast. Needs `forge build` (the mocks and the build to compare with).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Address, type Hex, keccak256 } from "viem";
import {
  checkCode,
  deployedContracts,
  linkedLibraries,
  stakingCodeHash,
  stakingContract,
} from "../../launch/code.ts";
import {
  type Deployment,
  deploy,
  LOCAL_DEPLOYED_PATH,
  type Options,
  parseArgs,
} from "../../launch/deploy.ts";
import { type CompleteManifest, PINNED, readManifest } from "../../launch/input.ts";
import { CONTRACTS_DIR, predict } from "../../launch/predict.ts";
import { completeJson, type RawManifest, synthetic } from "../../launch/testing.ts";
import { built, type Local, REAL_CODE, startLocal4663 } from "./chain.ts";

const PORT = 18611;
const HOLDER = synthetic(0x71) as Address;
const PRICE8 = 18_812_000_000n;

let node: Local;
let folder: string;
let path: string;
let manifest: CompleteManifest;
let clean: Hex;
const lines: string[] = [];

function writeManifest(change: (raw: RawManifest) => void = () => {}): void {
  const raw = completeJson();
  change(raw);
  writeFileSync(path, JSON.stringify(raw));
}
const run = (...args: string[]) => {
  lines.length = 0;
  const options = parseArgs(["--manifest", path, ...args]) as Options;
  return deploy(options, { print: (l) => lines.push(l), ask: () => null });
};
const said = () => lines.join("\n");
const nonce = (address: Address) => node.client.getTransactionCount({ address });

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "closari-deploy-"));
  path = join(folder, "manifest.json");
  writeManifest();
  manifest = readManifest(path).manifest;
  node = await startLocal4663(PORT);
  process.env[manifest.chain.rpcEnv] = node.rpc;
  await node.prepare(manifest, PRICE8);
  rmSync(LOCAL_DEPLOYED_PATH, { force: true });
  clean = await node.test.snapshot();
}, 120_000);

afterAll(async () => {
  await node?.stop();
  rmSync(folder, { recursive: true, force: true });
});

test("the pinned code hashes are those of the recorded runtime code", () => {
  for (const [name, code] of Object.entries(REAL_CODE))
    expect(keccak256(code)).toBe(PINNED[name as keyof typeof PINNED].codeHash);
});

test("the contracts link exactly the two libraries at nonces 0 and 1", () => {
  const names = deployedContracts(
    predict(manifest.deployer, manifest.clsr.stakingDeployer).addresses,
    {
      deployer: manifest.deployer,
      guardian: manifest.multisigs.guardian.address,
    },
  ).map(({ name }) => name);
  expect(linkedLibraries([...names, "ClsrStaking"])).toEqual(["MarketSettlement", "PriorMath"]);
});

describe("launch:deploy", () => {
  test("simulates without sending anything", async () => {
    expect(await run()).toBeNull();
    expect(said()).toContain("simulated only: nothing was sent");
    expect(await nonce(manifest.deployer)).toBe(0);
  }, 300_000);

  test("stops with the script's reason, and sends nothing", async () => {
    const { address } = manifest.multisigs.treasury;
    await node.send(address, built("MockSafe").abi, "setNonce", [1n]);
    await expect(run("--broadcast", "--unlocked")).rejects.toThrow("forge stopped");
    expect(said()).toContain('MultisigUsed("treasury", 1)');
    expect(await nonce(manifest.deployer)).toBe(0);
    await node.test.revert({ id: clean });
    clean = await node.test.snapshot();
  }, 300_000);

  test("a broadcast that is cut off goes on with --resume", async () => {
    // The account runs out of ETH after some of the eleven transactions.
    await node.test.setBalance({ address: manifest.deployer, value: 12n * 10n ** 15n });
    await expect(run("--broadcast", "--unlocked")).rejects.toThrow("--resume");
    const sent = await nonce(manifest.deployer);
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(11);
    expect(existsSync(LOCAL_DEPLOYED_PATH)).toBe(false);

    await node.test.setBalance({ address: manifest.deployer, value: 10n ** 19n });
    await run("--broadcast", "--resume", "--unlocked");
    expect(await nonce(manifest.deployer)).toBe(11);
    const d = JSON.parse(readFileSync(LOCAL_DEPLOYED_PATH, "utf8")) as Deployment;
    expect(d).toMatchObject(predict(manifest.deployer, manifest.clsr.stakingDeployer));
    rmSync(LOCAL_DEPLOYED_PATH);
    await node.test.revert({ id: clean });
    clean = await node.test.snapshot();
  }, 300_000);

  test("deploys at the predicted addresses and records what it sent", async () => {
    expect(await run("--broadcast", "--unlocked")).toBe(LOCAL_DEPLOYED_PATH);
    const { deployer, clsr } = manifest;
    const d = JSON.parse(readFileSync(LOCAL_DEPLOYED_PATH, "utf8")) as Deployment;
    expect(d).toMatchObject(predict(deployer, clsr.stakingDeployer));
    expect(d.manifestHash).toBe(readManifest(path).hash);
    expect(d.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(d.staking).toBeNull();
    expect(Object.keys(d.transactions)).toHaveLength(11);
    expect(await nonce(deployer)).toBe(11);
    const opening = await node.client.getTransactionReceipt({ hash: d.transactions.priorMath });
    expect(d.block).toBe(Number(opening.blockNumber));
  }, 300_000);

  test("the code on the chain is this build's, and one changed byte is found", async () => {
    const { addresses } = predict(manifest.deployer, manifest.clsr.stakingDeployer);
    const contracts = deployedContracts(addresses, {
      deployer: manifest.deployer,
      guardian: manifest.multisigs.guardian.address,
    });
    expect(await checkCode(node.client, contracts, addresses)).toEqual([]);

    const code = (await node.client.getCode({ address: addresses.pool })) as Hex;
    const at = 5_000;
    const other = code.slice(2 + 2 * at, 4 + 2 * at) === "00" ? "01" : "00";
    const changed = `${code.slice(0, 2 + 2 * at)}${other}${code.slice(4 + 2 * at)}` as Hex;
    await node.test.setCode({ address: addresses.pool, bytecode: changed });
    const [found, ...more] = await checkCode(node.client, contracts, addresses);
    expect(more).toEqual([]);
    expect(found?.contract).toBe("HousePool");
    expect(found?.what).toBe(`code at offset ${at}`);
    expect(found?.expected.slice(0, 4)).toBe(`0x${code.slice(2 + 2 * at, 4 + 2 * at)}`);
    expect(found?.actual.slice(0, 4)).toBe(`0x${other}`);
    await node.test.setCode({ address: addresses.pool, bytecode: code });

    // Another guardian in the manifest than on the chain: the immutable is named.
    const wrong = deployedContracts(addresses, { deployer: manifest.deployer, guardian: HOLDER });
    const [guardian] = await checkCode(node.client, wrong, addresses);
    expect(guardian?.contract).toBe("MarketFactory");
    expect(guardian?.what).toContain("the immutable guardian");
  });

  test("the checks after the deploy pass on it", async () => {
    const p = Bun.spawnSync(
      ["forge", "test", "--match-path", "test/fork/PostDeploy.t.sol", "-vv"],
      {
        cwd: CONTRACTS_DIR,
        env: {
          ...process.env,
          RPC_4663: node.rpc,
          DEPLOYMENT_FILE: "deployments/local/4663.json",
          REQUIRE_DEPLOYMENT: "true",
        },
      },
    );
    const out = p.stdout.toString();
    expect(out).toContain("7 passed; 0 failed; 1 skipped"); // the reserved staking address is empty
    expect(p.exitCode).toBe(0);
  }, 300_000);

  test("a node that is not anvil counts as the live chain", async () => {
    // The same chain behind a server that does not know anvil's own methods.
    const live = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const body = await request.text();
        if (body.includes("anvil_nodeInfo"))
          return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "no" } });
        const headers = { "content-type": "application/json" };
        return fetch(node.rpc, { method: "POST", body, headers });
      },
    });
    process.env[manifest.chain.rpcEnv] = `http://127.0.0.1:${live.port}`;
    try {
      await expect(run("--broadcast", "--unlocked")).rejects.toThrow("only on a local anvil node");
      await expect(run("--broadcast", "--ledger")).rejects.toThrow("4663.predicted.json");
      expect(lines).toEqual([]);
    } finally {
      process.env[manifest.chain.rpcEnv] = node.rpc;
      await live.stop(true);
    }
  });

  test("a second deploy from the same account is refused", async () => {
    await expect(run()).rejects.toThrow("the simulation refused the deploy");
    expect(said()).toContain("DeployerUsed");
  }, 300_000);

  test("--resume records a finished broadcast again", async () => {
    const before = readFileSync(LOCAL_DEPLOYED_PATH, "utf8");
    rmSync(LOCAL_DEPLOYED_PATH);
    await run("--broadcast", "--resume", "--unlocked");
    expect(readFileSync(LOCAL_DEPLOYED_PATH, "utf8")).toBe(before);
    expect(await nonce(manifest.deployer)).toBe(11);
  }, 300_000);
});

describe("launch:deploy --staking", () => {
  let token: Address;

  test("waits for $CLSR", async () => {
    await expect(run("--staking")).rejects.toThrow("$CLSR is not launched yet");
  });

  test("puts ClsrStaking at the reserved address and records its code hash", async () => {
    token = await node.create("ClsrToken", [10n ** 27n, HOLDER]);
    writeManifest((raw) => {
      raw.clsr.token = token;
      raw.clsr.holder = HOLDER;
      raw.staking.tiers = [
        "1000000000000000000000",
        "10000000000000000000000",
        "100000000000000000000000",
      ];
    });
    const record = readFileSync(LOCAL_DEPLOYED_PATH, "utf8");
    rmSync(LOCAL_DEPLOYED_PATH);
    await expect(run("--staking", "--broadcast", "--unlocked")).rejects.toThrow("comes before");
    expect(await nonce(manifest.clsr.stakingDeployer)).toBe(0);
    writeFileSync(LOCAL_DEPLOYED_PATH, record);
    await run("--staking", "--broadcast", "--unlocked");
    const d = JSON.parse(readFileSync(LOCAL_DEPLOYED_PATH, "utf8")) as Deployment;
    const { addresses } = predict(manifest.deployer, manifest.clsr.stakingDeployer);
    expect(d).toMatchObject(predict(manifest.deployer, manifest.clsr.stakingDeployer));
    expect(d.staking?.token.toLowerCase()).toBe(token.toLowerCase());
    // The build of `forge build` and the linked one that was deployed give the same hash.
    const hash = stakingCodeHash(token, addresses.timelock);
    expect(d.staking?.codeHash).toBe(hash);
    expect(keccak256((await node.client.getCode({ address: addresses.staking })) as Hex)).toBe(
      hash,
    );
    expect(stakingCodeHash(HOLDER, addresses.timelock)).not.toBe(hash);
    const contract = stakingContract(addresses.staking, token, addresses.timelock);
    expect(await checkCode(node.client, [contract], addresses)).toEqual([]);

    // A --resume of the finished main deploy changes nothing in the record.
    await run("--broadcast", "--resume", "--unlocked");
    expect(JSON.parse(readFileSync(LOCAL_DEPLOYED_PATH, "utf8"))).toEqual(d);
  }, 300_000);
});

test("no record of a local deploy stands where the real one goes", () => {
  expect(existsSync(join(CONTRACTS_DIR, "deployments/4663.json"))).toBe(false);
});
