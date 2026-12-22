// The comparison (M8 spec §6.4, layer 4): two replays of one dataset, value by value.

export type Comparison = {
  /** Token-days that both sides have, and the single values compared on them. */
  tokenDays: number;
  values: number;
  /** Token-days whose token state was not read: the corporate-action and pause guards are not measured on them. */
  unmeasured: number;
  /** Everything that makes the comparison fail; empty when the two sides agree on the whole dataset. */
  errors: string[];
};
type Line = { ticker?: unknown; iso?: unknown; token?: unknown };

/** Every single value of a line by its path, such as "close.price8" or "above[2].outcome". */
function values(v: unknown, path = ""): [string, string][] {
  if (typeof v !== "object" || v === null) return [[path, JSON.stringify(v) ?? "nothing"]];
  return Object.entries(v).flatMap(([k, x]) =>
    values(x, Array.isArray(v) ? `${path}[${k}]` : path === "" ? k : `${path}.${k}`),
  );
}

function byDay(name: string, lines: readonly Line[], errors: string[]): Map<string, Line> {
  const out = new Map<string, Line>();
  for (const line of lines) {
    const key = `${line.ticker} ${line.iso}`;
    if (out.has(key)) errors.push(`${key}: ${name} has it twice`);
    out.set(key, line);
  }
  return out;
}

/** `expected` is the number of token-days that verifyDataset counted. A side that left some out must not pass. */
export function compare(
  reference: readonly Line[],
  other: { name: string; lines: readonly Line[] },
  expected: number,
): Comparison {
  const errors: string[] = [];
  const [a, b] = [
    byDay("the reference", reference, errors),
    byDay(other.name, other.lines, errors),
  ];
  const out = { tokenDays: 0, values: 0, unmeasured: 0 };
  for (const day of new Set([...a.keys(), ...b.keys()])) {
    const [mine, theirs] = [a.get(day), b.get(day)];
    if (!mine || !theirs) {
      errors.push(`${day}: ${mine ? other.name : "the reference"} does not have it`);
      continue;
    }
    out.tokenDays += 1;
    if (mine.token !== "read" || theirs.token !== "read") out.unmeasured += 1;
    const [x, y] = [new Map(values(mine)), new Map(values(theirs))];
    for (const field of new Set([...x.keys(), ...y.keys()])) {
      out.values += 1;
      const [p, q] = [x.get(field) ?? "nothing", y.get(field) ?? "nothing"];
      if (p !== q) errors.push(`${day} ${field}: reference ${p}, ${other.name} ${q}`);
    }
  }
  if (out.tokenDays === 0 || out.tokenDays !== expected)
    errors.push(`compared ${out.tokenDays} token-days, the dataset has ${expected}`);
  return { ...out, errors };
}
