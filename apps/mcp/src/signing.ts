// The API serves typed data as JSON (integers as decimal strings, M5a D30). viem signers want bigints for integer
// fields. This converts by the declared types, nested structs included; it never changes a value.
export type JsonTypedData = {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
};

const INT = /^u?int\d*$/;

function convert(types: JsonTypedData["types"], type: string, value: unknown): unknown {
  if (type.endsWith("[]"))
    return (value as unknown[]).map((v) => convert(types, type.slice(0, -2), v));
  if (INT.test(type)) return BigInt(value as string | number | bigint);
  const fields = types[type];
  if (!fields) return value;
  const obj = value as Record<string, unknown>;
  return Object.fromEntries(fields.map((f) => [f.name, convert(types, f.type, obj[f.name])]));
}

export function toViemTypedData(td: JsonTypedData) {
  const { EIP712Domain: _domainType, ...types } = td.types;
  const domain: Record<string, unknown> = { ...td.domain };
  if (domain.chainId !== undefined) domain.chainId = Number(domain.chainId);
  return {
    domain,
    types,
    primaryType: td.primaryType,
    message: convert(types, td.primaryType, td.message) as Record<string, unknown>,
  };
}
