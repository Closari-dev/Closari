// Asking the test network's faucet for test money (apps/testnet, POST /faucet), and what its answers mean to a visitor.
import type { Address, Hex, PublicClient } from "viem";

export type FaucetState =
  | { kind: "idle" }
  | { kind: "waiting" }
  /** `arrived`: both transactions were seen in a block. */
  | { kind: "sent"; arrived: boolean }
  | { kind: "already" }
  | { kind: "full" }
  | { kind: "refused" }
  | { kind: "busy" }
  | { kind: "offline" };

export const FAUCET_TEXT: Readonly<Record<Exclude<FaucetState["kind"], "idle" | "sent">, string>> =
  {
    waiting: "Sending test money…",
    already:
      "This account or connection already got test money today. It opens again at midnight UTC.",
    full: "Today's test money is given out. It opens again at midnight UTC.",
    refused: "This account cannot get test money. Use an account of your own.",
    busy: "Many people are asking. Try again in a moment.",
    offline: "The faucet does not answer. Try again later.",
  };

export function faucetText(s: FaucetState): string | null {
  if (s.kind === "idle") return null;
  if (s.kind !== "sent") return FAUCET_TEXT[s.kind];
  return s.arrived
    ? "You got 0.05 test ETH and 1,000 test USDG."
    : "Test money is on its way. It can take a minute to arrive.";
}

/** The faucet's error codes (apps/testnet/src/faucet-reply.ts). An unknown code counts as offline. */
const BY_CODE: Readonly<Record<string, FaucetState>> = {
  ALREADY: { kind: "already" },
  DAY_FULL: { kind: "full" },
  REFUSED: { kind: "refused" },
  BAD_ADDRESS: { kind: "refused" },
  TOO_MANY: { kind: "busy" },
  BUSY: { kind: "busy" },
};
const HASH = /^0x[0-9a-fA-F]{64}$/;
/** The faucet's queue holds 20 people, each paid in well under a second. */
const ASK_MS = 30_000;
const ARRIVE_MS = 60_000;

/** Never throws: every failure is a state with a sentence of its own. */
export async function askFaucet(
  o: { url: string; account: Address; reader: Pick<PublicClient, "waitForTransactionReceipt"> },
  fetchFn: typeof fetch = fetch,
): Promise<FaucetState> {
  let hashes: Hex[];
  try {
    const res = await fetchFn(o.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: o.account }),
      signal: AbortSignal.timeout(ASK_MS),
    });
    const body = (await res.json()) as {
      ethTx?: unknown;
      usdgTx?: unknown;
      error?: { code?: unknown };
    } | null;
    if (!res.ok) {
      const code = body?.error?.code;
      return (
        (typeof code === "string" && Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : null) ?? {
          kind: "offline",
        }
      );
    }
    hashes = [body?.ethTx, body?.usdgTx].filter(
      (h): h is Hex => typeof h === "string" && HASH.test(h),
    );
    if (hashes.length !== 2) return { kind: "offline" };
  } catch {
    return { kind: "offline" };
  }
  try {
    const seen = await Promise.all(
      hashes.map((hash) => o.reader.waitForTransactionReceipt({ hash, timeout: ARRIVE_MS })),
    );
    return { kind: "sent", arrived: seen.every((r) => r.status === "success") };
  } catch {
    return { kind: "sent", arrived: false };
  }
}
