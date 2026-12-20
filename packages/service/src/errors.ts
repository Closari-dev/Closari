import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
} from "@closari/core";
import {
  type Abi,
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  InsufficientFundsError,
} from "viem";

type AbiError = Extract<Abi[number], { type: "error" }>;

const ALL: readonly Abi[] = [
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  settlementOracleAbi,
  stockTokenAllowListAbi,
];

const sig = (e: AbiError) => `${e.name}(${e.inputs.map((i) => i.type).join(",")})`;

/** Every custom error of every contract the services call, one entry per signature, so a revert bubbled from an
 *  inner call (a market inside settleMarkets, the pool inside sweep) still decodes. */
export const ERROR_ABI: AbiError[] = (() => {
  const seen = new Map<string, AbiError>();
  for (const abi of ALL)
    for (const item of abi)
      if (item.type === "error" && !seen.has(sig(item))) seen.set(sig(item), item);
  return [...seen.values()];
})();

export function withErrors(abi: Abi): Abi {
  const have = new Set(abi.filter((i): i is AbiError => i.type === "error").map(sig));
  return [...abi, ...ERROR_ABI.filter((e) => !have.has(sig(e)))];
}

export function revertName(err: unknown): string | undefined {
  if (!(err instanceof BaseError)) return undefined;
  const r = err.walk((e) => e instanceof ContractFunctionRevertedError);
  if (!(r instanceof ContractFunctionRevertedError)) return undefined;
  if (r.data?.errorName) return r.data.errorName;
  if (r.raw) {
    try {
      return decodeErrorResult({ abi: ERROR_ABI, data: r.raw }).errorName;
    } catch {
      // fall through
    }
  }
  if (r.reason) return `Error(${r.reason})`;
  return r.signature;
}

const FUNDS = /insufficient funds|exceeds transaction sender account balance/i;

/** The signer cannot pay for gas: retrying will not help, someone has to top it up. */
export function isInsufficientFunds(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return (
    err.walk(
      (e) =>
        e instanceof InsufficientFundsError ||
        (e instanceof BaseError && FUNDS.test(`${e.shortMessage} ${e.details}`)),
    ) !== null
  );
}

/** Safe to log or post: viem's short message (its full message can hold the RPC URL, and with it a provider key), or
 *  else only the error's name (a fetch error can hold a webhook URL). Never String(e). */
export function safeErrorText(e: unknown): string {
  if (e instanceof BaseError) return e.shortMessage;
  if (e instanceof Error) return e.name;
  return "unknown";
}

/** Consecutive tick failures at which a service raises its `tickFailed` alert. */
export const TICK_FAIL_ALERT = 3;

/** The consecutive-failure count after a tick, and whether to raise `tickFailed` (the alert sink rate limits it). */
export function tickHealth(prev: number, ok: boolean): { failures: number; alert: boolean } {
  const failures = ok ? 0 : prev + 1;
  return { failures, alert: failures >= TICK_FAIL_ALERT };
}
