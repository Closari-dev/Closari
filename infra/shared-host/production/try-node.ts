// Can a node carry the indexer and the keeper as their second one? enter-secrets.sh asks this before it saves an address.
//
//   printf '%s' "$url" | bun run infra/shared-host/production/try-node.ts
//
// The address comes on stdin, because it holds a provider's key and other users of a host can read every argument. No line here
// repeats it, nor what the node or the network says in an error: that can hold it too.
//
// It asks for things that are known, so a node that answers with nothing does not pass: Coinbase's NVDA token changed its multiplier
// in block 74,313,269 of Base, on 23 December 2026, with an event. It only reads.
import { chain } from "@closari/core";

const CHANGED = 74_313_269;
const NVDA = chain.LAUNCH_STOCKS[0] as chain.LaunchStock;
/** multiplier() */
const MULTIPLIER = "0x1b3ed722";
/** The keeper asks for so many blocks of event logs at once, for so many addresses, and packs so many calls into one request. */
export const NEEDS = { blocks: 10_000, addresses: 10, batch: 100 } as const;

type Reply = { id?: number; result?: unknown; error?: unknown };
type Ask = { method: string; params?: unknown[] };
const hex = (n: number) => `0x${n.toString(16)}`;
/** Ten addresses with few events: the launch's stocks and feeds, and some at which there is nothing. */
const watched = [
  ...chain.LAUNCH_STOCKS.flatMap((s) => [s.token, s.feed]),
  ...Array.from(
    { length: NEEDS.addresses },
    (_, i) => `0x${(i + 0xc105a21).toString(16).padStart(40, "0")}`,
  ),
].slice(0, NEEDS.addresses);

/** What is asked of a node, each with what is missing when it fails. */
export async function tryNode(
  url: string,
  o: { now?: number; timeoutMs?: number } = {},
): Promise<{ what: string; ok: boolean }[]> {
  const post = async (body: unknown): Promise<unknown> => {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
      // A redirect would carry the key to another host.
      redirect: "error",
    });
    return r.json();
  };
  const ask = async (a: Ask): Promise<unknown> => {
    const r = (await post({ jsonrpc: "2.0", id: 1, params: [], ...a })) as Reply;
    if (r.error !== undefined || r.result === undefined || r.result === null)
      throw new Error("refused");
    return r.result;
  };
  const logs = (from: number, to: number) =>
    ask({
      method: "eth_getLogs",
      params: [{ address: watched, fromBlock: hex(from), toBlock: hex(to) }],
    }) as Promise<{ address: string; blockNumber: string }[]>;
  const multiplierAt = (block: number | "latest") => ({
    method: "eth_call",
    params: [{ to: NVDA.token, data: MULTIPLIER }, block === "latest" ? block : hex(block)],
  });

  let head = 0;
  const parts: [string, () => Promise<boolean>][] = [
    [
      `it is a node of Base (chain ${chain.BASE.id})`,
      async () => Number(await ask({ method: "eth_chainId" })) === chain.BASE.id,
    ],
    [
      "its newest block is less than two minutes old",
      async () => {
        const b = (await ask({ method: "eth_getBlockByNumber", params: ["latest", false] })) as {
          number: string;
          timestamp: string;
        };
        head = Number(b.number);
        return Math.abs((o.now ?? Date.now() / 1_000) - Number(b.timestamp)) < 120;
      },
    ],
    [
      `it gives the event logs of ${NEEDS.blocks} blocks and ${NEEDS.addresses} addresses in one request`,
      async () => {
        const from = CHANGED - NEEDS.blocks / 2;
        const old = await logs(from, from + NEEDS.blocks - 1);
        const found = old.some(
          (l) =>
            Number(l.blockNumber) === CHANGED &&
            l.address.toLowerCase() === NVDA.token.toLowerCase(),
        );
        // The newest ones too: that is what the services ask for all day. A little below the head, which not every machine of a
        // provider has yet.
        return (
          found && head > 0 && Array.isArray(await logs(head - 20 - NEEDS.blocks + 1, head - 20))
        );
      },
    ],
    [
      "it keeps old state (an archive node)",
      async () => {
        const [before, after] = [
          await ask(multiplierAt(CHANGED - 1)),
          await ask(multiplierAt(CHANGED)),
        ];
        return BigInt(before as string) > 0n && BigInt(after as string) > BigInt(before as string);
      },
    ],
    [
      // Base's largest public node answers "archive requests require a token" instead, and the keeper could not tell what became of
      // a transaction that it has just sent. Asked by itself: in a batch that node says null now and then.
      "it says null for a transaction that nobody has sent",
      async () => {
        const hash = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
        for (const method of ["eth_getTransactionReceipt", "eth_getTransactionByHash"]) {
          const r = (await post({ jsonrpc: "2.0", id: 1, method, params: [hash] })) as Reply;
          if (r.error !== undefined || r.result !== null) return false;
        }
        return true;
      },
    ],
    [
      `it answers ${NEEDS.batch} calls in one request`,
      async () => {
        const calls = Array.from({ length: NEEDS.batch }, (_, id) => ({
          jsonrpc: "2.0",
          id,
          ...multiplierAt("latest"),
        }));
        const all = (await post(calls)) as Reply[];
        return (
          Array.isArray(all) &&
          new Set(
            all.filter((r) => typeof r.result === "string" && r.result !== "0x").map((r) => r.id),
          ).size === NEEDS.batch
        );
      },
    ],
  ];
  const out: { what: string; ok: boolean }[] = [];
  for (const [what, part] of parts) out.push({ what, ok: await part().catch(() => false) });
  return out;
}

if (import.meta.main) {
  const results = await tryNode((await Bun.stdin.text()).trim());
  for (const { what, ok } of results) console.log(`  ${ok ? "ok      " : "MISSING "} ${what}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
