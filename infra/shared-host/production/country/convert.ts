// Turns DB-IP's "IP to Country Lite" CSV (first address, last address, country) into lines for nginx's geo blocks, on stdout:
//   4 1.0.0.0-1.0.0.255 AU      6 2a01:4f8::/32 DE
// and a summary on stderr. update.sh runs it without any rights and checks every line again before nginx sees it.
//
//   bun convert.ts                 fetches this month's file from the publisher and compares it with the SHA-1 on its page
//   bun convert.ts --stdin         reads a .csv.gz from stdin (tests, or a file that was fetched elsewhere)

const PAGE = "https://db-ip.com/db/download/ip-to-country-lite";
const MAX_GZ = 30_000_000;
const MAX_CSV = 200_000_000;
/** nginx's radix tree takes four pointers a node. Each worker that ends copies the tree while it frees it, so what counts at a reload
 *  is this size times the number of workers. */
const NODE_BYTES = 32;
export const V6_BUDGET = 8_000_000;
const V6_LENGTHS = [48, 44, 40, 36, 32];

export type Range = { from: number; to: number; country: string };
/** IPv4: whole addresses. IPv6: the number of the /48 that each end is in, and whether that end cuts its /48. Kept this small because
 *  there are 700,000 of them, on a host with little memory to spare. */
type Row = Range & { v6: boolean; cutFrom: boolean; cutTo: boolean };
const LOW = (1n << 80n) - 1n;

const v4 = (s: string): number => {
  const p = s.split(".");
  if (p.length !== 4 || !p.every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) < 256))
    throw new Error("a malformed IPv4 address");
  return p.reduce((n, x) => n * 256 + Number(x), 0);
};
const v6 = (s: string): bigint => {
  const halves = s.split("::");
  const groups = (h: string | undefined) => (h ? h.split(":") : []);
  const [a, b] = [groups(halves[0]), groups(halves[1])];
  const gap = 8 - a.length - b.length;
  const all = halves.length === 2 ? [...a, ...Array<string>(Math.max(gap, 0)).fill("0"), ...b] : a;
  if (halves.length > 2 || all.length !== 8 || !all.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g)))
    throw new Error("a malformed IPv6 address");
  return all.reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
};
const v4Text = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");
const v6Text = (n: bigint) => {
  const g = Array.from({ length: 8 }, (_, i) =>
    ((n >> BigInt(112 - 16 * i)) & 0xffffn).toString(16),
  );
  while (g.length > 1 && g.at(-1) === "0") g.pop();
  return g.length === 8 ? g.join(":") : `${g.join(":")}::`;
};

export function parse(csv: string): Row[] {
  const rows: Row[] = [];
  const names = new Map<string, string>();
  let last: { six: boolean; to: number | bigint } | undefined;
  let at = 0;
  // Line by line and not split(): a second copy of the whole file would be the largest thing in memory.
  for (let start = 0; start < csv.length; ) {
    const found = csv.indexOf("\n", start);
    const end = found < 0 ? csv.length : found;
    const line = csv.slice(start, end).trim();
    start = end + 1;
    at++;
    if (line === "") continue;
    const [a = "", b = "", code = "", ...more] = line.replaceAll('"', "").split(",");
    const six = a.includes(":");
    if (more.length || !/^[A-Z]{2}$/.test(code) || six !== b.includes(":"))
      throw new Error(`line ${at} is not "first,last,country"`);
    const country = names.get(code) ?? code;
    names.set(country, country);
    const [from, to] = six ? [v6(a), v6(b)] : [v4(a), v4(b)];
    if (to < from) throw new Error(`line ${at} ends before it starts`);
    if (last && last.six === six && from <= last.to)
      throw new Error(`line ${at} overlaps the one before it`);
    last = { six, to };
    rows.push(
      typeof from === "bigint" && typeof to === "bigint"
        ? {
            v6: true,
            from: Number(from >> 80n),
            to: Number(to >> 80n),
            cutFrom: (from & LOW) !== 0n,
            cutTo: (to & LOW) !== LOW,
            country,
          }
        : { v6: false, from: Number(from), to: Number(to), cutFrom: false, cutTo: false, country },
    );
  }
  return rows;
}

/** Neighbours of one country become one range. ZZ is the publisher's word for "unknown" and gets no entry. */
export function merge(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of ranges) {
    if (r.country === "ZZ") continue;
    const p = out.at(-1);
    if (p && p.country === r.country && p.to + 1 === r.from) p.to = r.to;
    else out.push({ ...r });
  }
  return out;
}

/** IPv6 in networks of /`bits`. One that several countries share is unknown, because nobody can say which it is. */
export function coarse(rows: Row[], bits: number): { ranges: Range[]; shared: number } {
  const size = 2 ** (48 - bits);
  const parts = new Map<number, string>();
  const ranges: Range[] = [];
  const part = (unit: number, country: string) => {
    const was = parts.get(unit);
    parts.set(unit, was === undefined || was === country ? country : "ZZ");
  };
  for (const r of rows) {
    if (!r.v6) continue;
    let from = Math.floor(r.from / size);
    let to = Math.floor(r.to / size);
    const cutStart = r.cutFrom || r.from % size !== 0;
    const cutEnd = r.cutTo || r.to % size !== size - 1;
    if (cutStart) part(from, r.country);
    if (cutEnd && !(cutStart && from === to)) part(to, r.country);
    if (cutStart) from++;
    if (cutEnd) to--;
    if (from <= to) ranges.push({ from, to, country: r.country });
  }
  let shared = 0;
  for (const [unit, country] of parts) {
    if (country === "ZZ") shared++;
    ranges.push({ from: unit, to: unit, country });
  }
  ranges.sort((a, b) => a.from - b.from);
  return { ranges: merge(ranges), shared };
}

/** The fewest networks that make up the ranges: the first one's number and the length of its prefix. */
export function networks(
  ranges: Range[],
  bits: number,
): { at: number; len: number; country: string }[] {
  const out: { at: number; len: number; country: string }[] = [];
  for (const { from, to, country } of ranges) {
    let at = from;
    while (at <= to) {
      let size = 1;
      let len = bits;
      while (len > 0 && at % (size * 2) === 0 && at + size * 2 - 1 <= to) {
        size *= 2;
        len--;
      }
      out.push({ at, len, country });
      at += size;
    }
  }
  return out;
}

/** What nginx's radix tree needs for them: one node for each bit that no earlier network has in common. */
export function treeBytes(nets: { at: number; len: number }[], bits: number): number {
  let nodes = 1;
  let last: { at: number; len: number } | undefined;
  for (const n of nets) {
    let common = 0;
    if (last) {
      const most = Math.min(n.len, last.len);
      while (
        common < most &&
        Math.floor(n.at / 2 ** (bits - common - 1)) ===
          Math.floor(last.at / 2 ** (bits - common - 1))
      )
        common++;
    }
    nodes += n.len - common;
    last = n;
  }
  return nodes * NODE_BYTES;
}

// What is no public IPv4 address (IANA's special-purpose registry, multicast and the reserved end).
const SPECIAL = [
  "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24",
  "192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3",
]
  .join(" ")
  .split(" ")
  .map((c) => {
    const [a = "", len] = c.split("/");
    return { from: v4(a), to: v4(a) + 2 ** (32 - Number(len)) - 1 };
  });
/** The share of the public IPv4 addresses that have no country. */
export function unknownShare(ranges: Range[]): number {
  const all = 2 ** 32 - SPECIAL.reduce((n, s) => n + s.to - s.from + 1, 0);
  let known = 0;
  for (const r of ranges) {
    known += r.to - r.from + 1;
    for (const s of SPECIAL)
      known -= Math.max(0, Math.min(r.to, s.to) - Math.max(r.from, s.from) + 1);
  }
  return 1 - known / all;
}

export type Limits = { rows: number; countries: number; unknown: number };
const LIMITS: Limits = { rows: 300_000, countries: 200, unknown: 0.1 };

export function convert(
  csv: string,
  limits = LIMITS,
  budget = V6_BUDGET,
): { lines: string[]; summary: string } {
  const rows = parse(csv);
  if (rows.length < limits.rows) throw new Error(`only ${rows.length} rows`);
  const four = merge(
    rows.filter((r) => !r.v6).map(({ from, to, country }) => ({ from, to, country })),
  );
  const countries = new Set(four.map((r) => r.country)).size;
  if (countries < limits.countries) throw new Error(`only ${countries} countries`);
  const unknown = unknownShare(four);
  if (unknown > limits.unknown)
    throw new Error(`${(unknown * 100).toFixed(1)}% of the public IPv4 addresses have no country`);
  for (const bits of V6_LENGTHS) {
    const { ranges, shared } = coarse(rows, bits);
    const nets = networks(ranges, bits);
    const bytes = treeBytes(nets, bits);
    if (bytes > budget) continue;
    if (nets.length === 0) throw new Error("no IPv6 networks");
    return {
      lines: [
        ...four.map((r) => `4 ${v4Text(r.from)}-${v4Text(r.to)} ${r.country}`),
        ...nets.map((n) => `6 ${v6Text(BigInt(n.at) << BigInt(128 - bits))}/${n.len} ${n.country}`),
      ],
      summary:
        `${rows.length} rows, ${countries} countries; IPv4: ${four.length} ranges, ${(unknown * 100).toFixed(2)}% of the public ` +
        `addresses unknown; IPv6: ${nets.length} networks, exact to /${bits}, ${shared} of these shared by several countries and ` +
        `so unknown, about ${Math.round(bytes / 1e6)} MB in nginx`,
    };
  }
  throw new Error("the IPv6 part is too large for nginx");
}

/** The CSV's address and SHA-1 on the publisher's page. A file older than two months is not this month's. */
export function release(html: string, now: Date): { url: string; sha1: string } {
  const found =
    /<dd>CSV<\/dd>(?:(?!<dd>MMDB<\/dd>)[\s\S])*?<dt>SHA1SUM<\/dt>\s*<dd[^>]*>([0-9a-f]{40})<\/dd>(?:(?!<dd>MMDB<\/dd>)[\s\S])*?href=['"](https:\/\/download\.db-ip\.com\/free\/dbip-country-lite-(\d{4})-(\d{2})\.csv\.gz)['"]/.exec(
      html,
    );
  const [, sha1, url, year, month] = found ?? [];
  if (!sha1 || !url)
    throw new Error("the publisher's page has no CSV with a SHA-1: has it changed?");
  const age =
    now.getUTCFullYear() * 12 + now.getUTCMonth() - (Number(year) * 12 + Number(month) - 1);
  if (age < 0 || age > 2)
    throw new Error(`the file on the publisher's page is of ${year}-${month}`);
  return { url, sha1 };
}
const sha1 = (b: Uint8Array) => new Bun.CryptoHasher("sha1").update(b).digest("hex");

export function unpack(gz: Uint8Array, expected?: string): string {
  if (gz.length > MAX_GZ) throw new Error("the file is too large");
  const csv = Bun.gunzipSync(new Uint8Array(gz));
  if (csv.length > MAX_CSV) throw new Error("the unpacked file is too large");
  // The page does not say whether its sum is of the packed or the unpacked file.
  if (expected && sha1(gz) !== expected && sha1(csv) !== expected)
    throw new Error("the file does not have the SHA-1 of the publisher's page");
  return new TextDecoder("utf-8", { fatal: true }).decode(csv);
}
async function get(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} answers ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
async function fetched(): Promise<string> {
  const { url, sha1: sum } = release(new TextDecoder().decode(await get(PAGE)), new Date());
  console.error(url);
  return unpack(await get(url), sum);
}

if (import.meta.main) {
  try {
    const csv = process.argv.includes("--stdin")
      ? unpack(new Uint8Array(await Bun.stdin.arrayBuffer()))
      : await fetched();
    const { lines, summary } = convert(csv);
    await Bun.write(Bun.stdout, `${lines.join("\n")}\n`);
    console.error(summary);
  } catch (e) {
    console.error(`no country map: ${e instanceof Error ? e.message : "unknown error"}`);
    process.exit(1);
  }
}
