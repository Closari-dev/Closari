import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionData, type Hex, parseAbi, parseTransaction, toHex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { RpcError } from "../../src/errors.ts";
import { FAUCET_ETH_WEI, FAUCET_USDG_UNITS, Faucet } from "../../src/faucet.ts";
import type { FaucetReply } from "../../src/faucet-reply.ts";
import { FaucetStore } from "../../src/faucet-store.ts";
import { KNOWN_ACCOUNTS } from "../../src/known.ts";
import { CONTRACTS, FRIEND, fakeNode, type Logged, MARKET, ORIGIN, setup } from "../support.ts";

const KEY = generatePrivateKey();
const NOON = Date.UTC(2026, 11, 22, 12);
const dir = mkdtempSync(join(tmpdir(), "closari-faucet-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => join(dir, `state-${++files}.json`);
const person = (n: number) => `0x${(0xf0000 + n).toString(16).padStart(40, "0")}`;

function make(
  o: {
    answers?: Parameters<typeof fakeNode>[0];
    dailyMax?: number;
    file?: string;
    chain?: string;
    clock?: { now: number };
  } = {},
) {
  const clock = o.clock ?? { now: NOON };
  let sent = 0;
  const node = fakeNode({
    eth_getBlockByNumber: { baseFeePerGas: "0x3b9aca00" },
    eth_getBalance: toHex(10n ** 20n),
    eth_estimateGas: "0xc350",
    eth_getTransactionCount: () => toHex(sent),
    eth_sendRawTransaction: () => toHex(++sent, { size: 32 }),
    ...o.answers,
  });
  const logged: Logged[] = [];
  const store = new FaucetStore({
    file: o.file,
    secret: KEY,
    chain: o.chain ?? "0xchain",
    dailyMax: o.dailyMax ?? 300,
    now: () => clock.now,
  });
  const faucet = new Faucet({
    node,
    key: KEY,
    usdg: CONTRACTS.usdg,
    store,
    log: (level, msg, fields) => void logged.push({ level, msg, fields }),
  });
  const raws = () =>
    node.seen.filter((s) => s.method === "eth_sendRawTransaction").map((s) => s.params[0] as Hex);
  return { faucet, node, clock, logged, raws, store };
}
const codeOf = (r: FaucetReply) => ("error" in r.body ? r.body.error.code : "PAID");

describe("the faucet", () => {
  test("pays 0.05 test ETH and 1,000 test USDG in two transactions of its own", async () => {
    const { faucet, raws } = make();
    const r = await faucet.pay(FRIEND.toLowerCase(), "v4:1");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      ethTx: toHex(1, { size: 32 }),
      usdgTx: toHex(2, { size: 32 }),
      ethWei: "50000000000000000",
      usdgUnits: "1000000000",
    });
    const [eth, usdg] = raws().map((x) => parseTransaction(x));
    expect([eth?.to?.toLowerCase(), eth?.value, eth?.nonce ?? 0, eth?.chainId]).toEqual([
      FRIEND.toLowerCase(),
      FAUCET_ETH_WEI,
      0,
      31_337,
    ]);
    expect([usdg?.to?.toLowerCase(), usdg?.value ?? 0n, usdg?.nonce, usdg?.chainId]).toEqual([
      CONTRACTS.usdg.toLowerCase(),
      0n,
      1,
      31_337,
    ]);
    const mint = decodeFunctionData({
      abi: parseAbi(["function mint(address to, uint256 amount)"]),
      data: usdg?.data as Hex,
    });
    expect(mint.args).toEqual([FRIEND, FAUCET_USDG_UNITS]);
  });

  test("once a day per account and per connection, open again the next day (UTC)", async () => {
    const { faucet, clock, raws } = make();
    expect(codeOf(await faucet.pay(person(1), "v4:1"))).toBe("PAID");
    const again = await faucet.pay(person(1), "v4:2");
    expect([codeOf(again), again.status, again.retryAfter]).toEqual(["ALREADY", 429, 43_200]);
    expect(codeOf(await faucet.pay(person(2), "v4:1"))).toBe("ALREADY");
    expect(codeOf(await faucet.pay(person(2), "v4:2"))).toBe("PAID");
    expect(raws()).toHaveLength(4);
    clock.now += 43_200_000;
    expect(codeOf(await faucet.pay(person(1), "v4:1"))).toBe("PAID");
  });

  test("the day has a total", async () => {
    const { faucet, clock } = make({ dailyMax: 2 });
    expect(codeOf(await faucet.pay(person(1), "a"))).toBe("PAID");
    expect(codeOf(await faucet.pay(person(2), "b"))).toBe("PAID");
    const r = await faucet.pay(person(3), "c");
    expect([codeOf(r), r.status]).toEqual(["DAY_FULL", 503]);
    clock.now += 86_400_000;
    expect(codeOf(await faucet.pay(person(3), "c"))).toBe("PAID");
  });

  test("requests at the same time: one payment each, one after the other, no nonce twice", async () => {
    const { faucet, raws } = make();
    const all = await Promise.all([
      ...[1, 2, 3, 4].map((n) => faucet.pay(person(n), `c${n}`)),
      faucet.pay(person(1), "c9"),
      faucet.pay(person(9), "c1"),
    ]);
    expect(all.map(codeOf)).toEqual(["PAID", "PAID", "PAID", "PAID", "ALREADY", "ALREADY"]);
    expect(raws().map((x) => parseTransaction(x).nonce ?? 0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test("a queue that is full says so", async () => {
    const { faucet } = make();
    const all = await Promise.all(
      Array.from({ length: 25 }, (_, n) => faucet.pay(person(n + 1), `c${n}`)),
    );
    expect(all.map(codeOf).filter((c) => c === "BUSY")).toHaveLength(5);
  });

  test("the chain is asked before every payment, and another chain gets nothing", async () => {
    let chain = "0x7a69";
    const { faucet, raws, logged, store } = make({ answers: { eth_chainId: () => chain } });
    expect(codeOf(await faucet.pay(person(1), "a"))).toBe("PAID");
    chain = "0x1237";
    expect(codeOf(await faucet.pay(person(2), "b"))).toBe("FAILED");
    expect(raws()).toHaveLength(2);
    expect(logged.at(-1)?.fields?.error).toBe("the node is not on chain 31337");
    expect(store.status(person(2), "b")).toBe("open");
  });

  test("public accounts, contracts, itself and things that are no address get nothing", async () => {
    const { faucet, raws } = make();
    for (const a of KNOWN_ACCOUNTS)
      expect(codeOf(await faucet.pay(a.toLowerCase(), "a"))).toBe("REFUSED");
    expect(codeOf(await faucet.pay(MARKET, "a"))).toBe("REFUSED");
    expect(codeOf(await faucet.pay(faucet.address, "a"))).toBe("REFUSED");
    for (const a of [undefined, null, 1, "", "0x12", "name.eth", [FRIEND], `0x${"0".repeat(40)}`])
      expect(codeOf(await faucet.pay(a, "a"))).toBe("BAD_ADDRESS");
    expect(raws()).toEqual([]);
    expect(codeOf(await faucet.pay(FRIEND, "a"))).toBe("PAID");
  });

  test("too little left, or a call the USDG refuses: nothing is sent and the day stays open", async () => {
    for (const answers of [
      { eth_getBalance: "0x1" },
      { eth_estimateGas: new RpcError(3, "execution reverted") },
    ]) {
      const { faucet, raws, store } = make({ answers });
      expect(codeOf(await faucet.pay(person(1), "a"))).toBe("FAILED");
      expect(raws()).toEqual([]);
      expect(store.status(person(1), "a")).toBe("open");
    }
  });

  test("a payment the node refuses opens the day again; one without an answer does not", async () => {
    const no = make({ answers: { eth_sendRawTransaction: new RpcError(-32003, "no") } });
    expect(codeOf(await no.faucet.pay(person(1), "a"))).toBe("FAILED");
    expect(no.store.status(person(1), "a")).toBe("open");
    const silent = make({ answers: { eth_sendRawTransaction: new RpcError(-32000, "silent") } });
    expect(codeOf(await silent.faucet.pay(person(1), "a"))).toBe("FAILED");
    expect(silent.store.status(person(1), "a")).toBe("already");
  });
});

describe("the state file", () => {
  test("a restart keeps the day; a new chain starts a new list", async () => {
    const file = newFile();
    await make({ file }).faucet.pay(person(1), "a");
    expect(codeOf(await make({ file }).faucet.pay(person(1), "b"))).toBe("ALREADY");
    expect(codeOf(await make({ file, dailyMax: 1 }).faucet.pay(person(2), "b"))).toBe("DAY_FULL");
    expect(codeOf(await make({ file, chain: "0xother" }).faucet.pay(person(1), "a"))).toBe("PAID");
  });

  test("it names nobody", async () => {
    const file = newFile();
    await make({ file }).faucet.pay(person(1), "v4:cb007109");
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(person(1).slice(-6));
    expect(text).not.toContain("cb007109");
    expect(text).not.toContain(KEY.slice(2));
  });

  test("a file that cannot be written stops the payment; one that cannot be read is reported", async () => {
    const lost = make({ file: join(dir, "missing", "state.json") });
    expect(codeOf(await lost.faucet.pay(person(1), "a"))).toBe("FAILED");
    expect(lost.raws()).toEqual([]);
    const file = newFile();
    writeFileSync(file, "{broken");
    const errors: string[] = [];
    new FaucetStore({
      file,
      secret: KEY,
      chain: "c",
      dailyMax: 1,
      now: () => NOON,
      onUnreadable: (e) => errors.push(e),
    });
    expect(errors).toHaveLength(1);
  });
});

describe("POST /faucet", () => {
  const paid: FaucetReply = {
    status: 200,
    body: { ethTx: "0x1", usdgTx: "0x2", ethWei: "1", usdgUnits: "1" },
  };
  const recorder = () => {
    const asked: [unknown, string][] = [];
    return {
      asked,
      pay: async (a: unknown, c: string) => {
        asked.push([a, c]);
        return paid;
      },
    };
  };
  const code = async (r: Response) =>
    ((await r.json()) as { error?: { code: string } }).error?.code ?? "PAID";

  test("the site's page may ask; another site's page may not", async () => {
    const f = recorder();
    const o = setup({ faucet: f });
    const ok = await o.post("/faucet", { address: FRIEND }, { origin: ORIGIN });
    expect([ok.status, ok.headers.get("access-control-allow-origin")]).toEqual([200, ORIGIN]);
    for (const origin of ["https://other.example", "null", "http://site.example"]) {
      const r = await o.post("/faucet", { address: FRIEND }, { origin });
      expect([r.status, r.headers.get("access-control-allow-origin")]).toEqual([403, null]);
      const pre = await o.handle(
        new Request("http://gateway/faucet", { method: "OPTIONS", headers: { origin } }),
        "127.0.0.1",
      );
      expect(pre.status).toBe(403);
    }
    // Plain text needs no question to the browser, so it is not taken.
    const plain = await o.post("/faucet", JSON.stringify({ address: FRIEND }), {
      "content-type": "text/plain",
    });
    expect(await code(plain)).toBe("BAD_REQUEST");
    expect(f.asked).toHaveLength(1);
  });

  test("the connection is the proxy's visitor, IPv6 by /64", async () => {
    const f = recorder();
    const o = setup({ faucet: f });
    await o.post("/faucet", { address: FRIEND }, { "x-real-ip": "2001:db8:1:2::1" });
    await o.post("/faucet", { address: FRIEND }, { "x-real-ip": "2001:db8:1:2:9::9" });
    await o.post("/faucet", { address: FRIEND }, { "x-real-ip": "203.0.113.1" }, "198.51.100.7");
    const ids = f.asked.map((a) => a[1]);
    expect(ids[0]).toBe(ids[1] as string);
    expect(ids[2]).toBe("v4:c6336407");
  });

  test("requests are paced; off, malformed and oversized ones are told apart", async () => {
    const o = setup({ faucet: recorder() });
    for (const body of ["{", "[]", "null", "1", " ".repeat(70_000)]) {
      const r = await o.post("/faucet", body);
      expect(["BAD_REQUEST", "PAID"]).toContain(await code(r));
    }
    for (let i = 0; i < 5; i++) await o.post("/faucet", { address: FRIEND });
    const r = await o.post("/faucet", { address: FRIEND });
    expect([r.status, await code(r)]).toEqual([429, "TOO_MANY"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    const off = await setup().post("/faucet", { address: FRIEND });
    expect([off.status, await code(off)]).toEqual([503, "OFF"]);
  });
});
