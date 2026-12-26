import { describe, expect, test } from "bun:test";
import { createPublicClient, custom, HttpRequestError, RpcRequestError } from "viem";
import { RPC_REST_MS, type RpcName, twoRpcs } from "../src/two-rpcs.ts";

const url = "https://rpc.example";
const silence = () => new HttpRequestError({ url, status: 503 });
const refusal = (message: string, code = -32000) =>
  new RpcRequestError({ body: {}, url, error: { code, message } });

type Says = Partial<Record<RpcName, (method: string) => unknown>>;
/** Two RPCs that answer "0x1", or what `says` returns; an Error is thrown. */
function setup(says: Says = {}, chainId?: number) {
  let now = 0;
  const asked: string[] = [];
  const rpc = (n: RpcName) =>
    custom(
      {
        request: async ({ method }: { method: string }) => {
          asked.push(`${n[0]}:${method.replace("eth_", "")}`);
          const x = says[n]?.(method) ?? "0x1";
          if (x instanceof Error) throw x;
          return x;
        },
      },
      { retryCount: 0 },
    );
  const two = twoRpcs({ primary: rpc("primary"), secondary: rpc("secondary") }, { now: () => now });
  if (chainId !== undefined) two.serves(chainId);
  const client = createPublicClient({ transport: two.transport });
  return {
    two,
    says,
    asked,
    ask: () => client.request({ method: "eth_blockNumber" }, { retryCount: 0 }),
    /** Who was asked since the last look. */
    who: () => asked.splice(0).join(" "),
    later: (ms: number) => {
      now += ms;
    },
  };
}

describe("twoRpcs: who is asked", () => {
  test("a primary that did not answer rests for a while; the second one answers meanwhile", async () => {
    const k = setup({ primary: silence });
    for (let i = 0; i < 3; i++) expect(await k.ask()).toBe("0x1");
    expect(k.who()).toBe("p:blockNumber s:blockNumber s:blockNumber s:blockNumber");
    k.says.primary = undefined;
    k.later(RPC_REST_MS);
    await k.ask();
    expect(k.who()).toBe("p:blockNumber");
  });

  test("it does not rest while it is the only one that may be asked", async () => {
    const k = setup({ primary: silence });
    k.two.avoid("secondary");
    await expect(k.ask()).rejects.toThrow();
    k.who();
    k.says.primary = undefined;
    expect(await k.ask()).toBe("0x1");
    expect(k.who()).toBe("p:blockNumber");
  });

  test("one that is wanted again is asked at once, although it failed a moment ago", async () => {
    const k = setup({ primary: silence });
    await k.ask();
    k.says.primary = undefined;
    k.who();
    k.two.avoid(null);
    await k.ask();
    expect(k.who()).toBe("p:blockNumber");
  });

  test("one that is avoided is not asked, even when the other one fails", async () => {
    const k = setup({ secondary: silence });
    k.two.avoid("primary");
    await expect(k.ask()).rejects.toThrow();
    expect(k.who()).not.toContain("p:");
  });

  test("an answer with an error in it, or a refused size, is no reason to rest", async () => {
    for (const e of [refusal("header not found"), new HttpRequestError({ url, status: 413 })]) {
      const k = setup({ primary: () => e });
      await k.ask();
      await k.ask();
      expect(k.who()).toBe("p:blockNumber s:blockNumber p:blockNumber s:blockNumber");
    }
  });

  test("a revert is an answer: nobody else is asked", async () => {
    const k = setup({ primary: () => refusal("execution reverted", 3) });
    await expect(k.ask()).rejects.toThrow("execution reverted");
    expect(k.who()).toBe("p:blockNumber");
  });
});

describe("twoRpcs: what is said when nobody has the answer", () => {
  const poor = () => refusal("insufficient funds for gas * price + value");
  test.each([
    ["the second one is silent", { primary: poor, secondary: silence }, null],
    ["the primary is silent", { primary: silence, secondary: poor }, null],
    ["the second one is passed over", { primary: poor }, "secondary"],
    ["the primary is passed over", { secondary: poor }, "primary"],
  ] as [string, Says, RpcName | null][])(
    "%s: the refusal of the one that answered",
    async (_, says, avoid) => {
      const k = setup(says);
      k.two.avoid(avoid);
      await expect(k.ask()).rejects.toThrow("insufficient funds");
    },
  );
});

describe("twoRpcs: the chain id", () => {
  const isChain = (id: string) => (method: string) => (method === "eth_chainId" ? id : undefined);

  test("is asked once before anything else, for many reads at a time too, and again after a silence", async () => {
    const k = setup({ primary: isChain("0x2105") }, 8453);
    await Promise.all([k.ask(), k.ask(), k.ask()]);
    expect(k.who()).toBe("p:chainId p:blockNumber p:blockNumber p:blockNumber");
    await k.ask();
    expect(k.who()).toBe("p:blockNumber");
    k.says.primary = silence;
    k.says.secondary = isChain("0x2105");
    await k.ask();
    expect(k.who()).toBe("p:blockNumber s:chainId s:blockNumber");
    k.says.primary = isChain("0x2105");
    k.two.avoid(null);
    await k.ask();
    expect(k.who()).toBe("p:chainId p:blockNumber");
  });

  test("one of another chain is asked nothing else, and what the right one refuses is heard", async () => {
    const k = setup(
      {
        primary: (m) => (m === "eth_chainId" ? "0x2105" : refusal("insufficient funds")),
        secondary: isChain("0x1"),
      },
      8453,
    );
    await expect(k.ask()).rejects.toThrow("insufficient funds");
    expect(k.who()).toBe("p:chainId p:blockNumber s:chainId");
    k.two.avoid("primary");
    await expect(k.ask()).rejects.toThrow("another chain");
  });

  test("one that has just named it is not asked again", async () => {
    const k = setup({}, 8453);
    k.two.proven("primary", true);
    await k.ask();
    expect(k.who()).toBe("p:blockNumber");
    k.two.proven("primary", false);
    k.two.proven("secondary", true);
    await k.ask(); // the primary answers "0x1" for its chain id
    expect(k.who()).toBe("p:chainId s:blockNumber");
  });
});
