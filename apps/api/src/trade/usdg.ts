import { getState, type Sql, setState } from "@closari/db";
import { type AlertBook, type Logger, revertName, safeErrorText } from "@closari/service";
import {
  type Address,
  domainSeparator,
  type Hex,
  type PublicClient,
  parseAbi,
  type TypedDataDomain,
} from "viem";

export const usdgAbi = parseAbi([
  "function name() view returns (string)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "error FacetNotFound()",
]);
export const FACET_NOT_FOUND = "0x800ab12c";
export type UsdgMode = "eip3009" | "permit2";
export const PROBE_EVERY_MS = 600_000;
const ZERO32 = `0x${"00".repeat(32)}` as Hex;

/** USDG has no eip712Domain() or version(): match DOMAIN_SEPARATOR() against name() with versions "1" and "2". */
export function matchDomain(
  sep: Hex,
  name: string,
  chainId: number,
  usdg: Address,
): TypedDataDomain | null {
  for (const version of ["1", "2"]) {
    const d = { name, version, chainId, verifyingContract: usdg };
    if (domainSeparator({ domain: d }).toLowerCase() === sep.toLowerCase()) return d;
  }
  return null;
}

export async function deriveDomain(
  client: PublicClient,
  usdg: Address,
  chainId: number,
  override: { name?: string; version?: string },
  log: Logger,
): Promise<TypedDataDomain | null> {
  const [sep, name] = await Promise.all([
    client.readContract({ address: usdg, abi: usdgAbi, functionName: "DOMAIN_SEPARATOR" }),
    client.readContract({ address: usdg, abi: usdgAbi, functionName: "name" }),
  ]);
  if (override.name && override.version) {
    const d = { name: override.name, version: override.version, chainId, verifyingContract: usdg };
    if (domainSeparator({ domain: d }).toLowerCase() !== sep.toLowerCase())
      log("warn", "USDG_EIP712_NAME/VERSION do not match DOMAIN_SEPARATOR(); using them as set");
    return d;
  }
  return matchDomain(sep, name, chainId, usdg);
}

/** D36: authorizationState(probe, 0x0). Success: EIP-3009; FacetNotFound(): Permit2; anything else: unknown. */
export async function probeUsdg(
  client: PublicClient,
  usdg: Address,
  probe: Address,
): Promise<UsdgMode | "unknown"> {
  try {
    await client.readContract({
      address: usdg,
      abi: usdgAbi,
      functionName: "authorizationState",
      args: [probe, ZERO32],
    });
    return "eip3009";
  } catch (e) {
    const name = revertName(e);
    return name === "FacetNotFound" || name === FACET_NOT_FOUND ? "permit2" : "unknown";
  }
}

export class UsdgService {
  mode: UsdgMode | "unknown" = "unknown";
  domain: TypedDataDomain | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly o: {
      client: PublicClient;
      usdg: Address;
      chainId: number;
      sql: Sql;
      alerts: AlertBook;
      log: Logger;
      probe: Address;
      override: { name?: string; version?: string };
    },
  ) {}

  async init(): Promise<void> {
    const prev = await getState<{ mode: UsdgMode }>(this.o.sql, "usdg.mode");
    if (prev?.mode === "eip3009" || prev?.mode === "permit2") this.mode = prev.mode;
    this.domain = await deriveDomain(
      this.o.client,
      this.o.usdg,
      this.o.chainId,
      this.o.override,
      this.o.log,
    ).catch((e) => {
      this.o.log("warn", "USDG domain not read", { error: safeErrorText(e) });
      return null;
    });
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const r = await probeUsdg(this.o.client, this.o.usdg, this.o.probe).catch(
      () => "unknown" as const,
    );
    const now = Math.floor(Date.now() / 1_000);
    if (r === "unknown") {
      await this.o.alerts.raise(
        "usdgProbeFailed",
        "usdgProbeFailed",
        "warn",
        "the USDG EIP-3009 probe failed; the previous mode stays",
      );
      await setState(this.o.sql, "usdg.mode", {
        mode: this.mode,
        at: now,
        domain: this.domain !== null,
        probe: "failed",
      });
      return;
    }
    await this.o.alerts.clear("usdgProbeFailed");
    // A change raises usdgModeChanged; a probe that finds the same mode again (one cycle stable) resolves it.
    if (r === this.mode) await this.o.alerts.clear("usdgModeChanged");
    else if (this.mode !== "unknown")
      await this.o.alerts.raise(
        "usdgModeChanged",
        "usdgModeChanged",
        "warn",
        "the USDG signing mode changed",
        { from: this.mode, to: r },
      );
    this.mode = r;
    await setState(this.o.sql, "usdg.mode", {
      mode: r,
      at: now,
      domain: this.domain !== null,
      probe: "ok",
    });
  }

  eip3009Ready(): boolean {
    return this.mode === "eip3009" && this.domain !== null;
  }

  start(): void {
    this.timer = setInterval(() => {
      this.refresh().catch((e) =>
        this.o.log("warn", "USDG probe failed", { error: safeErrorText(e) }),
      );
    }, PROBE_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
