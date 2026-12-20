import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { noPg } from "@closari/db/testing";
import { acct, keyOf } from "@closari/keeper/anvil";
import {
  type Address,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  type Hex,
  hashTypedData,
  http,
  parseAbi,
  serializeErc6492Signature,
  serializeErc8010Signature,
} from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";
import { foundry } from "viem/chains";
import { ERC1271_GAS, hashKey, type KeyService, linkTypedData } from "../../src/keys.ts";
import { type Stack, startStack } from "../stack.ts";
import { call } from "../support.ts";

const PORT = Number(process.env.API_KEYS_TEST_RPC_PORT ?? 18603);
const artifactOf = (name: string) =>
  join(
    import.meta.dir,
    "..",
    "..",
    "..",
    "..",
    "contracts",
    "out",
    "MockERC1271.sol",
    `${name}.json`,
  );
const ARTIFACT = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "..",
  "contracts",
  "out",
  "MockERC1271.sol",
  "MockERC1271.json",
);

describe.skipIf(noPg())("stake links and tiers (spec §8.6)", () => {
  let s: Stack;
  let keys: KeyService;
  beforeAll(async () => {
    s = await startStack(PORT);
    keys = s.deps.services.keys as KeyService;
  }, 900_000);
  afterAll(async () => {
    await s?.stop();
  });
  const now = () => s.deps.now();
  const signLink = (key: string, who: ReturnType<typeof acct>, issuedAt: number) =>
    who.signTypedData(
      linkTypedData(s.deps.chainId, hashKey(key), who.address, BigInt(issuedAt)) as never,
    );
  const linkWith = async (key: string, who: ReturnType<typeof acct>, issuedAt = now()) =>
    keys.link(key, {
      account: who.address,
      issuedAt,
      signature: await signLink(key, who, issuedAt),
    });

  test("an EOA link: tier from mature stake (1,000 CLSR → 1, 10,000 → 2), no stake → 0", async () => {
    const k1 = (await keys.create("10.1.1.1")).key;
    expect((await linkWith(k1, acct(10))).tier).toBe(1);
    const k2 = (await keys.create("10.1.1.1")).key;
    expect((await linkWith(k2, acct(11))).tier).toBe(2);
    const k3 = (await keys.create("10.1.1.1")).key;
    expect((await linkWith(k3, acct(6))).tier).toBe(0);
    expect((await keys.resolve(k2))?.tier).toBe(2);
  });

  test("over HTTP: POST /v1/keys then POST /v1/keys/link with the key in the header", async () => {
    const created = (await (
      await call(s.app, "/v1/keys", {
        method: "POST",
        headers: { "content-type": "application/json", "x-real-ip": "203.0.113.40" },
        body: "{}",
      })
    ).json()) as { data: { key: string } };
    const key = created.data.key;
    const issuedAt = now();
    const r = await call(s.app, "/v1/keys/link", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        "x-real-ip": "203.0.113.40",
      },
      body: JSON.stringify({
        account: acct(10).address,
        issuedAt,
        signature: await signLink(key, acct(10), issuedAt),
      }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      data: { account: Address; tier: number; expiresAt: number };
    };
    expect(body.data).toEqual({
      account: acct(10).address,
      tier: 1,
      expiresAt: issuedAt + 30 * 86_400,
    });
    const noKey = await call(s.app, "/v1/keys/link", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-ip": "203.0.113.41" },
      body: JSON.stringify({ account: acct(10).address, issuedAt, signature: "0x12" }),
    });
    expect(noKey.status).toBe(401);
  });

  test("an ERC-1271 account links with its owner's signature", async () => {
    const owner = acct(9);
    const artifact = (await Bun.file(ARTIFACT).json()) as {
      abi: unknown;
      bytecode: { object: Hex };
    };
    const w = createWalletClient({ account: owner, chain: foundry, transport: http(s.chain.rpc) });
    const hash = await w.deployContract({
      abi: artifact.abi as never,
      bytecode: artifact.bytecode.object,
      args: [owner.address],
    });
    const smart = getAddress(
      (await s.chain.client.waitForTransactionReceipt({ hash })).contractAddress as Address,
    );
    const key = (await keys.create("10.1.1.2")).key;
    const issuedAt = now();
    const td = linkTypedData(s.deps.chainId, hashKey(key), smart, BigInt(issuedAt));
    const raw = await sign({ hash: hashTypedData(td as never), privateKey: keyOf(9), to: "hex" });
    const r = await keys.link(key, { account: smart, issuedAt, signature: raw });
    expect([r.account, r.tier]).toEqual([smart, 0]);
    // Someone else's signature does not link the smart account.
    const other = await sign({ hash: hashTypedData(td as never), privateKey: keyOf(8), to: "hex" });
    const key2 = (await keys.create("10.1.1.2")).key;
    await expect(
      keys.link(key2, { account: smart, issuedAt, signature: other }),
    ).rejects.toMatchObject({ code: "STAKE_LINK_INVALID" });
  });

  async function deploy(name: string, owner: ReturnType<typeof acct>): Promise<Address> {
    const artifact = (await Bun.file(artifactOf(name)).json()) as {
      abi: unknown;
      bytecode: { object: Hex };
    };
    const w = createWalletClient({ account: owner, chain: foundry, transport: http(s.chain.rpc) });
    const hash = await w.deployContract({
      abi: artifact.abi as never,
      bytecode: artifact.bytecode.object,
      args: [owner.address],
    });
    return getAddress(
      (await s.chain.client.waitForTransactionReceipt({ hash })).contractAddress as Address,
    );
  }

  test("an ERC-1271 account that needs more than 300,000 gas is refused", async () => {
    const smart = await deploy("MockERC1271GasHeavy", acct(9));
    const key = (await keys.create("10.1.1.6")).key;
    const issuedAt = now();
    const td = linkTypedData(s.deps.chainId, hashKey(key), smart, BigInt(issuedAt));
    const raw = await sign({ hash: hashTypedData(td as never), privateKey: keyOf(9), to: "hex" });
    // Without the cap the contract does accept the signature: the gas cap is what refuses it.
    const abi = parseAbi(["function isValidSignature(bytes32, bytes) view returns (bytes4)"]);
    const data = encodeFunctionData({
      abi,
      functionName: "isValidSignature",
      args: [hashTypedData(td as never), raw],
    });
    const uncapped = await s.chain.client.call({ to: smart, data });
    expect(uncapped.data?.slice(0, 10)).toBe("0x1626ba7e");
    await expect(s.chain.client.call({ to: smart, data, gas: ERC1271_GAS })).rejects.toThrow();
    await expect(
      keys.link(key, { account: smart, issuedAt, signature: raw }),
    ).rejects.toMatchObject({ code: "STAKE_LINK_INVALID" });
  });

  test("ERC-6492 and ERC-8010 wrapped signatures are refused, even around a valid one", async () => {
    const key = (await keys.create("10.1.1.7")).key;
    const issuedAt = now();
    const valid = await signLink(key, acct(10), issuedAt);
    const w6492 = serializeErc6492Signature({
      address: acct(10).address,
      data: "0x1234",
      signature: valid,
    });
    const w8010 = serializeErc8010Signature({
      // A real signed 7702 authorisation (to any address): the wrapper must be well formed to be recognised.
      authorization: await privateKeyToAccount(keyOf(10)).signAuthorization({
        address: acct(9).address,
        chainId: s.deps.chainId,
        nonce: 0,
      }),
      signature: valid,
    });
    for (const signature of [w6492, w8010])
      await expect(
        keys.link(key, { account: acct(10).address, issuedAt, signature }),
      ).rejects.toMatchObject({ code: "STAKE_LINK_INVALID" });
    // The bare signature links.
    expect(
      (await keys.link(key, { account: acct(10).address, issuedAt, signature: valid })).tier,
    ).toBe(1);
  });

  test("concurrent links of one account never leave more than 3", async () => {
    const ks = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => (await keys.create(`10.1.2.${i}`)).key),
    );
    const results = await Promise.allSettled(ks.map((k) => linkWith(k, acct(7))));
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const [n] = await s.t.sql<{ n: number }[]>`
      select count(*)::int as n from api_key_links where account = ${Buffer.from(acct(7).address.slice(2), "hex")}`;
    expect(n?.n).toBe(3);
  });

  test("bad signature, stale issuedAt, another account's signature and a key without a link", async () => {
    const key = (await keys.create("10.1.1.3")).key;
    await expect(
      keys.link(key, {
        account: acct(10).address,
        issuedAt: now(),
        signature: `0x${"11".repeat(65)}`,
      }),
    ).rejects.toMatchObject({ code: "STAKE_LINK_INVALID" });
    await expect(linkWith(key, acct(10), now() - 601)).rejects.toMatchObject({
      code: "STAKE_LINK_INVALID",
    });
    // acct(6) signs a link that names acct(11): an account mismatch.
    const issuedAt = now();
    const forged = await acct(6).signTypedData(
      linkTypedData(s.deps.chainId, hashKey(key), acct(11).address, BigInt(issuedAt)) as never,
    );
    await expect(
      keys.link(key, { account: acct(11).address, issuedAt, signature: forged }),
    ).rejects.toMatchObject({ code: "STAKE_LINK_INVALID" });
    expect((await keys.resolve(key))?.tier).toBe(0);
  });

  test("a 4th link of one account drops the oldest; an expired link falls back to tier 0", async () => {
    const ks: string[] = [];
    for (let i = 0; i < 4; i++) {
      ks.push((await keys.create("10.1.1.4")).key);
      await linkWith(ks[i] as string, acct(11));
      await Bun.sleep(5);
    }
    expect((await keys.resolve(ks[0] as string))?.account).toBeNull();
    expect((await keys.resolve(ks[3] as string))?.tier).toBe(2);
    const [n] = await s.t.sql<{ n: number }[]>`
      select count(*)::int as n from api_key_links where account = ${Buffer.from(acct(11).address.slice(2), "hex")}`;
    expect(n?.n).toBe(3);
    await s.t
      .sql`update api_key_links set expires_at = now() - interval '1 second' where key_hash = ${Buffer.from(hashKey(ks[3] as string).slice(2), "hex")}`;
    expect((await keys.resolve(ks[3] as string))?.tier).toBe(0);
  });

  test("purge deletes keys unused for 90 days with their links", async () => {
    const key = (await keys.create("10.1.1.5")).key;
    await linkWith(key, acct(10));
    const h = Buffer.from(hashKey(key).slice(2), "hex");
    await s.t.sql`update api_keys set last_used_day = current_date - 91 where key_hash = ${h}`;
    expect(await keys.purge()).toBeGreaterThanOrEqual(1);
    const [k] = await s.t.sql<
      { n: number }[]
    >`select count(*)::int as n from api_keys where key_hash = ${h}`;
    const [l] = await s.t.sql<
      { n: number }[]
    >`select count(*)::int as n from api_key_links where key_hash = ${h}`;
    expect([k?.n, l?.n]).toEqual([0, 0]);
  });
});
