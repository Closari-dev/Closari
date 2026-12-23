// Prints a made-up country file (.csv.gz) in the size and shape of the real one, for the rehearsal and the memory measurement. The
// countries are invented, except for the addresses that try.sh asks about.
//
//   bun fixture.ts > made-up.csv.gz

/** Rows of each family: DB-IP Lite had 711,243 rows in all in December 2026. */
const FOUR = 330_000;
const SIX = 380_000;
/** What try.sh and the rehearsal ask about; ZZ is the publisher's word for "unknown". */
const PINNED_FOUR: [number, number, string][] = [
  [0x08080800, 0x080808ff, "US"],
  [0x7f000000, 0x7fffffff, "ZZ"],
  [0x823b0000, 0x823bffff, "CH"],
  [0x850b0000, 0x850bffff, "JP"],
  [0xc0000200, 0xc00002ff, "ZZ"],
];
const PINNED_SIX: [string, string, string][] = [
  ["2001:620::", "2001:620:ffff:ffff:ffff:ffff:ffff:ffff", "CH"],
  ["2600:1700::", "2600:1700:ffff:ffff:ffff:ffff:ffff:ffff", "US"],
  ["2a01:4f8::", "2a01:4f8:7fff:ffff:ffff:ffff:ffff:ffff", "DE"],
  ["2a01:4f8:8000::", "2a01:4f8:ffff:ffff:ffff:ffff:ffff:ffff", "FR"],
];
const CODES = Array.from({ length: 230 }, (_, i) =>
  String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26)),
);

export function fixture(four = FOUR, six = SIX): string {
  let seed = 20_261_227;
  const random = () => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
    return seed / 0x80000000;
  };
  let was = "";
  const code = () => {
    let c = was;
    while (c === was) c = CODES[Math.floor(random() * CODES.length)] ?? "JP";
    was = c;
    return c;
  };
  const out: string[] = [];
  const dotted = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");
  const cuts = new Set<number>([0x01000000, ...PINNED_FOUR.flatMap(([a, b]) => [a, b + 1])]);
  while (cuts.size < four) cuts.add((0x010000 + Math.floor(random() * 0xdeffff)) * 256);
  const sorted = [...cuts]
    .sort((a, b) => a - b)
    .filter((n) => !PINNED_FOUR.some(([a, b]) => n > a && n <= b));
  const name = new Map(PINNED_FOUR.map(([a, , country]) => [a, country]));
  sorted.forEach((from, i) => {
    const to = (sorted[i + 1] ?? 0xe0000000) - 1;
    out.push(`${dotted(from)},${dotted(to)},${name.get(from) ?? code()}`);
  });
  // IPv6: networks of /32 one after the other, as the registries give them out, and every few of them cut into /48.
  const text = (hi: number, third: number, end: boolean) =>
    `${Math.floor(hi / 65536).toString(16)}:${(hi % 65536).toString(16)}:${third.toString(16)}${end ? ":ffff".repeat(5) : "::"}`;
  const rows: [number, string][] = PINNED_SIX.map(([a, b, c]) => {
    const [x = "0", y = "0"] = a.split(":");
    return [Number.parseInt(x, 16) * 65536 + Number.parseInt(y, 16), `${a},${b},${c}`];
  });
  const pinned = new Set(rows.map(([hi]) => hi));
  const blocks = [0x24000000, 0x26000000, 0x28000000, 0x2a000000, 0x2c000000];
  let made = rows.length;
  for (let i = 0; made < six; i++) {
    const hi = (blocks[i % blocks.length] ?? 0) + Math.floor(i / blocks.length) * 8;
    if (pinned.has(hi)) continue;
    if (i % 4 !== 0) {
      rows.push([hi, `${text(hi, 0, false)},${text(hi, 0xffff, true)},${code()}`]);
      made++;
      continue;
    }
    let third = 0;
    const lines: string[] = [];
    for (let k = 0; k < 24 && third < 0xffff; k++) {
      // Prefixes, each at a multiple of its size, as real delegations are.
      let size = 2 ** (4 + Math.floor(random() * 9));
      while (third % size !== 0) size /= 2;
      const next = Math.min(0xffff, third + size - 1);
      lines.push(`${text(hi, third, false)},${text(hi, next, true)},${code()}`);
      third = next + 1;
    }
    made += lines.length;
    rows.push([hi, lines.join("\n")]);
  }
  rows.sort((a, b) => a[0] - b[0]);
  return `${[...out, ...rows.map(([, l]) => l)].join("\n")}\n`;
}

if (import.meta.main)
  await Bun.write(Bun.stdout, Bun.gzipSync(new TextEncoder().encode(fixture())));
