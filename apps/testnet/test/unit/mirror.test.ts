import { describe, expect, test } from "bun:test";
import { type Address, getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadMirrorConfig, REAL_FEEDS } from "../../src/mirror/config.ts";
import { type MirrorDeps, PriceMirror, SILENT_SECONDS } from "../../src/mirror/mirror.ts";
import { pauseSeconds } from "../../src/mirror/open.ts";
import { BACK_MAX, missingRounds, type Round, WRITE_MAX } from "../../src/mirror/rounds.ts";

const P1 = 1n << 64n;
const at = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
type Row = [answer: bigint, updatedAt: number];

/** A feed with rounds 1, 2, 3 … of `phase`; it answers zeros for a round it does not have. */
function feed(rows: Row[], phase = 1n) {
  const f = {
    rows,
    down: false,
    failAt: 0,
    reads: 0,
    async readContract({ functionName, args }: { functionName: string; args?: readonly bigint[] }) {
      f.reads += 1;
      if (f.down) throw new Error("fetch failed");
      const n =
        functionName === "latestRoundData" ? f.rows.length : Number((args?.[0] ?? 0n) & (P1 - 1n));
      if (f.failAt === n) throw new Error("fetch failed");
      const [answer, updatedAt] = f.rows[n - 1] ?? [0n, 0];
      return [(phase << 64n) | BigInt(n), answer, BigInt(updatedAt), BigInt(updatedAt), 0n];
    },
  };
  return f;
}
const latest = (rows: Row[], phase = 1n): Round => {
  const [answer, updatedAt] = rows.at(-1) as Row;
  return { roundId: (phase << 64n) | BigInt(rows.length), answer, updatedAt };
};
const missing = (real: Row[], mock: Round, now: number, start = false, phase = 1n) =>
  missingRounds(feed(real, phase) as never, at(1), latest(real, phase), mock, now, start);
/** A stand-in's round that the mirror wrote (not the deploy's own, which is round 1). */
const copied = (answer: bigint, updatedAt: number): Round => ({
  roundId: P1 | 7n,
  answer,
  updatedAt,
});
const pairs = (w: { answer: bigint; updatedAt: number }[]) => w.map((x) => [x.answer, x.updatedAt]);

describe("missingRounds", () => {
  const real: Row[] = [
    [100n, 1_000],
    [101n, 1_100],
    [102n, 1_200],
    [103n, 1_300],
  ];

  test("every newer round, oldest to newest, with the same answer and time", async () => {
    expect(pairs(await missing(real, copied(100n, 1_000), 9_999))).toEqual([
      [101n, 1_100],
      [102n, 1_200],
      [103n, 1_300],
    ]);
    expect(await missing(real, copied(103n, 1_300), 9_999)).toEqual([]);
  });

  test("none from the future of the local chain; they come once its time has passed them", async () => {
    expect(pairs(await missing(real, copied(100n, 1_000), 1_200))).toEqual([
      [101n, 1_100],
      [102n, 1_200],
    ]);
  });

  test("none older than the stand-in's latest, even when the node that answers is behind", async () => {
    expect(await missing(real, copied(999n, 1_301), 9_999)).toEqual([]);
    expect(await missing(real, copied(999n, 1_300), 9_999)).toEqual([]);
  });

  test("a long gap: bounded walk, bounded writes, and the next pass goes on where this one stopped", async () => {
    const many: Row[] = Array.from({ length: 700 }, (_, i) => [BigInt(i + 1), 1_000 + i]);
    const f = feed(many);
    const one = await missingRounds(f as never, at(1), latest(many), copied(0n, 1), 99_999);
    expect(one).toHaveLength(WRITE_MAX);
    // The newest BACK_MAX rounds, from the oldest of them on.
    expect(one[0]?.updatedAt).toBe(1_000 + 700 - BACK_MAX);
    expect(f.reads).toBeLessThanOrEqual(BACK_MAX + 25);
    const last = one.at(-1) as { answer: bigint; updatedAt: number };
    const two = await missing(many, copied(last.answer, last.updatedAt), 99_999);
    expect(two[0]?.updatedAt).toBe(last.updatedAt + 1);
  });

  test("the walk stays in the real feed's current phase", async () => {
    expect(pairs(await missing(real, copied(5n, 500), 9_999, false, 2n))).toEqual(
      real.map(([a, u]) => [a, u]),
    );
  });

  test("a read that fails on the way back fails the list: a gap must not look complete", async () => {
    const f = feed(real);
    f.failAt = 2;
    await expect(
      missingRounds(f as never, at(1), latest(real), copied(1n, 1), 9_999),
    ).rejects.toThrow();
  });

  test("the deploy's made-up price is replaced by the real one, stamped with the local time", async () => {
    const deployed: Round = { roundId: P1 | 1n, answer: 18_812n, updatedAt: 5_000 };
    expect(pairs(await missing(real, deployed, 5_010))).toEqual([[103n, 5_010]]);
    // In the deploy's own second there is no later time to stamp yet.
    expect(await missing(real, deployed, 5_000)).toEqual([]);
    expect(await missing(real, { ...deployed, answer: 103n }, 5_010)).toEqual([]);
    expect(await missing([[0n, 1_300]], deployed, 5_010)).toEqual([]);
  });

  test("a price the keeper's mock mode wrote is replaced at the very start only", async () => {
    const mocked = copied(777n, 5_000);
    expect(pairs(await missing(real, mocked, 5_010, true))).toEqual([[103n, 5_010]]);
    expect(await missing(real, mocked, 5_010)).toEqual([]);
  });
});

describe("PriceMirror", () => {
  const account = privateKeyToAccount(generatePrivateKey());
  function setup(o: { real?: Record<string, Row[]>; sent?: number } = {}) {
    const real: Record<string, ReturnType<typeof feed>> = {};
    const mock: Record<string, ReturnType<typeof feed>> = {};
    const names = Object.keys(o.real ?? { AAA: [[100n, 1_000]] });
    const feeds = names.map((ticker, i) => ({ ticker, real: at(0x100 + i), mock: at(0x200 + i) }));
    for (const [i, t] of names.entries()) {
      real[feeds[i]?.real as string] = feed((o.real ?? { AAA: [[100n, 1_000]] })[t] as Row[]);
      mock[feeds[i]?.mock as string] = feed([[5n, 500]]);
    }
    const s = {
      clock: 1_000_000,
      localChain: 31_337,
      sourceChain: 4663,
      head: 9_000,
      pending: 0,
      sourceDown: false,
      writes: [] as [string, bigint, number, number][],
      raised: [] as string[],
      resolved: [] as string[],
      logs: [] as string[],
      real,
      mock,
      feeds,
    };
    let nonce = o.sent ?? 0;
    const deps = {
      source: {
        getChainId: async () => {
          if (s.sourceDown) throw new Error("fetch failed");
          return s.sourceChain;
        },
        readContract: (a: { address: Address }) => {
          if (s.sourceDown) return Promise.reject(new Error("fetch failed"));
          return (real[a.address] as ReturnType<typeof feed>).readContract(a as never);
        },
      },
      local: {
        getChainId: async () => s.localChain,
        getBlock: async () => ({ timestamp: BigInt(s.head) }),
        getBalance: async () => 10n ** 18n,
        getTransactionCount: async ({ blockTag }: { blockTag?: string }) =>
          nonce + (blockTag === "pending" ? s.pending : 0),
        waitForTransactionReceipt: async () => ({ status: "success" }),
        readContract: (a: { address: Address }) =>
          (mock[a.address] as ReturnType<typeof feed>).readContract(a as never),
      },
      wallet: {
        chain: undefined,
        writeContract: async (w: { address: Address; args: [bigint, bigint]; nonce: number }) => {
          s.writes.push([w.address, w.args[0], Number(w.args[1]), w.nonce]);
          (mock[w.address] as ReturnType<typeof feed>).rows.push([w.args[0], Number(w.args[1])]);
          nonce = w.nonce + 1;
          return "0x01";
        },
      },
      account,
      feeds,
      log: (level: string, msg: string, f?: unknown) =>
        void s.logs.push(
          `${level} ${msg} ${JSON.stringify(f, (_k, v) => (String(v) === v ? v : typeof v === "bigint" ? `${v}` : v))}`,
        ),
      alerts: {
        raise: (k: string) => {
          s.raised.push(k);
          return true;
        },
        resolve: (k: string) => void s.resolved.push(k),
      },
      clock: () => s.clock,
    } as unknown as MirrorDeps;
    return { s, mirror: new PriceMirror(deps) };
  }

  test("copies new rounds once, with nonces in order", async () => {
    const { s, mirror } = setup({
      real: {
        AAA: [
          [100n, 1_000],
          [101n, 1_100],
        ],
        BBB: [[200n, 1_050]],
      },
    });
    expect(await mirror.pass()).toEqual({ ok: true, written: 3 });
    const by = (i: number) =>
      s.writes.filter((w) => w[0] === s.feeds[i]?.mock).map((w) => [w[1], w[2]]);
    expect(by(0)).toEqual([
      [100n, 1_000],
      [101n, 1_100],
    ]);
    expect(by(1)).toEqual([[200n, 1_050]]);
    expect(s.writes.map((w) => w[3])).toEqual([0, 1, 2]);
    expect(await mirror.pass()).toEqual({ ok: true, written: 0 });
  });

  test("writes on chain 31337 only, asked before every write", async () => {
    const { s, mirror } = setup();
    s.localChain = 4663;
    expect((await mirror.pass()).ok).toBe(false);
    expect(s.writes).toEqual([]);
    expect(s.logs.join()).toContain("not on chain 31337");
    // The chain changes between the reads and the write.
    const b = setup();
    let asked = 0;
    Object.defineProperty(b.s, "localChain", { get: () => (asked++ === 0 ? 31_337 : 1) });
    expect((await b.mirror.pass()).ok).toBe(false);
    expect(asked).toBeGreaterThan(1);
    expect(b.s.writes).toEqual([]);
  });

  test("reads chain 4663 only", async () => {
    const { s, mirror } = setup();
    s.sourceChain = 1;
    expect((await mirror.pass()).ok).toBe(false);
    expect(s.writes).toEqual([]);
  });

  test("a silent source: nothing is written, one alert after 5 minutes, resolved when it is back", async () => {
    const { s, mirror } = setup();
    s.sourceDown = true;
    await mirror.pass();
    s.clock += SILENT_SECONDS - 1;
    await mirror.pass();
    expect(s.raised).toEqual([]);
    s.clock += 1;
    expect(await mirror.pass()).toEqual({ ok: false, written: 0 });
    expect(s.raised).toEqual(["priceMirrorSilent"]);
    expect(s.writes).toEqual([]);
    s.sourceDown = false;
    expect(await mirror.pass()).toEqual({ ok: true, written: 1 });
    expect(s.resolved).toContain("priceMirrorSilent");
  });

  test("one silent feed does not hold up the others", async () => {
    const { s, mirror } = setup({ real: { AAA: [[100n, 1_000]], BBB: [[200n, 1_050]] } });
    (s.real[s.feeds[0]?.real as string] as ReturnType<typeof feed>).down = true;
    expect(await mirror.pass()).toEqual({ ok: false, written: 1 });
    expect(s.writes.map((w) => w[1])).toEqual([200n]);
  });

  test("while earlier writes wait for a block, nothing is written twice", async () => {
    const { s, mirror } = setup();
    s.pending = 1;
    expect(await mirror.pass()).toEqual({ ok: false, written: 0 });
    expect(s.writes).toEqual([]);
  });

  test("a mocked price is replaced when the key has never written here, and left alone after", async () => {
    const real = { AAA: [[100n, 1_000]] as Row[] };
    for (const [sent, writes] of [
      [0, 1],
      [3, 0],
    ] as const) {
      const { s, mirror } = setup({ real, sent });
      const rows = (s.mock[at(0x200)] as ReturnType<typeof feed>).rows;
      rows.push([98n, 5_000], [99n, 6_000]);
      await mirror.pass();
      expect(s.writes).toHaveLength(writes);
      if (writes) expect(s.writes[0]?.slice(1, 3)).toEqual([100n, 9_000]);
      // The keeper's mock mode must not run beside the mirror; if it does, its price is not fought over.
      rows.push([97n, 9_500]);
      s.head = 9_900;
      await mirror.pass();
      expect(s.writes).toHaveLength(writes);
    }
  });

  test("no log line holds a URL of an error", async () => {
    const { s, mirror } = setup();
    const secret = "https://rpc.example/v2/secret-key";
    // A plain error, as a library might throw it, and one with viem's short message.
    const plain = new Error(`could not reach ${secret}`);
    const errors = [
      plain,
      Object.assign(new Error("x"), { shortMessage: `HTTP failed ${secret}` }),
    ];
    (s.real[at(0x100)] as ReturnType<typeof feed>).readContract = () =>
      Promise.reject(errors.shift());
    await mirror.pass();
    await mirror.pass();
    expect(s.logs.join()).toContain("real feed not read");
    expect(s.logs.join()).not.toContain("secret-key");
  });
});

describe("settings", () => {
  const good = {
    SOURCE_RPC_URL: "https://rpc.example/secret-key",
    RPC_URL: "http://127.0.0.1:18545",
    FACTORY_ADDRESS: at(9),
    MIRROR_PRIVATE_KEY: `0x${"5a".repeat(32)}`,
  };
  test("defaults, and a key that is not everybody's", () => {
    expect(loadMirrorConfig(good).everySeconds).toBe(15);
    const known = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    expect(() => loadMirrorConfig({ ...good, MIRROR_PRIVATE_KEY: known })).toThrow(/public test/);
    expect(() => loadMirrorConfig({ ...good, MIRROR_PRIVATE_KEY: "0x12" })).toThrow(/32 bytes/);
    expect(() => loadMirrorConfig({})).toThrow(/SOURCE_RPC_URL is required/);
  });
  test("the real feeds are those of the launch configuration", () => {
    expect(Object.keys(REAL_FEEDS)).toHaveLength(12);
    expect(REAL_FEEDS.NVDA).toBe("0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15");
  });
  test("the pause doubles with each failure, up to two minutes", () => {
    expect([0, 1, 2, 3, 4, 50].map((n) => pauseSeconds(15, n))).toEqual([
      15, 30, 60, 120, 120, 120,
    ]);
  });
});
