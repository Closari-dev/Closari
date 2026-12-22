import {
  exchangeCalendarAbi,
  feeRouterAbi,
  housePoolAbi,
  iLMSRMarketAbi,
  marketFactoryAbi,
  safeErrorText,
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

/** The name of the error a call reverted with. A revert known only by its text is `Error(<text>)`; that text can be the
 *  node's own, so it goes through safeErrorText, and an alert key must leave it out. */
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
  if (r.reason) return `Error(${safeErrorText({ shortMessage: r.reason })})`;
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

/** Safe to log or post: the start of viem's short message with anything that looks like a URL blanked (its full message
 *  can hold the RPC URL, and with it a provider key), or else only the error's name (a fetch error can hold a webhook
 *  URL). Never String(e). One definition for every service: core's. */
export { hideUrl, safeErrorText } from "@closari/core";

/** Consecutive tick failures at which a service raises its `tickFailed` alert. */
export const TICK_FAIL_ALERT = 3;

/** The consecutive-failure count after a tick, and whether to raise `tickFailed` (the alert sink rate limits it). */
export function tickHealth(prev: number, ok: boolean): { failures: number; alert: boolean } {
  const failures = ok ? 0 : prev + 1;
  return { failures, alert: failures >= TICK_FAIL_ALERT };
}
