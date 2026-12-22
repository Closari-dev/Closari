/** The JSON-RPC codes the gateway answers with (JSON-RPC 2.0 and EIP-1474). */
export const CODE = {
  PARSE: -32700,
  INVALID: -32600,
  METHOD: -32601,
  PARAMS: -32602,
  INTERNAL: -32603,
  UPSTREAM: -32000,
  REFUSED: -32003,
  LIMIT: -32005,
} as const;

/** An error whose message is safe to send: the gateway's own text, or a node message that was cleaned. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export const badParams = (what: string) => new RpcError(CODE.PARAMS, `Invalid params: ${what}.`);
export const refused = (why: string) => new RpcError(CODE.REFUSED, `Transaction refused: ${why}.`);
