// Turns DB-IP's "IP to Country Lite" CSV (first address, last address, country) into lines for nginx's geo blocks, on stdout:
//   4 1.0.0.0-1.0.0.255 AU             IPv4
//   6 42.1.4.248-42.1.4.248 DE         IPv6: the upper 32 bits, written as an IPv4 address (2a01:4f8::/32)
//   6 42.1.4.249-42.1.4.249 00a3       a /32 that is not of one country has a number of its own, in four hex digits
//   7 0.163.0.0-0.163.127.255 FR       that number and the next 16 bits: 2a01:4f9:0::/33
// The reason for this form: nginx keeps ranges of IPv4 addresses in a few megabytes. Its form for IPv6 is a tree, which each worker
// copies when it ends; exact, that was 29 MB for each worker at every reload (December 2026). nginx-country.conf does the lookup.
//
// and a summary on stderr. update.sh runs it without any rights and checks every line again before nginx sees it.
//
//   bun convert.ts                 fetches this month's file from the publisher and compares it with the SHA-1 on its page
//   bun convert.ts --stdin         reads a .csv.gz from stdin (tests, or a file that was fetched elsewhere)

const PAGE = "https://db-ip.com/db/download/ip-to-country-lite";
const MAX_GZ = 30_000_000;
const MAX_CSV = 200_000_000;
/** The public IPv6 addresses, 2000::/3, in numbers of /48. Everything else is unknown, whatever the file says of it. */
const SIX_FROM = 0x2000_0000_0000;
const SIX_TO = 0x3fff_ffff_ffff;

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

/** Appends a range; a neighbour of the same country is made longer instead. ZZ is the publisher's word for "unknown" and gets no entry. */
function add(out: Range[], from: number, to: number, country: string): void {
  if (country === "ZZ") return;
  const p = out.at(-1);
  if (p && p.country === country && p.to + 1 === from) p.to = to;
  else out.push({ from, to, country });
}
export function merge(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const r of ranges) add(out, r.from, r.to, r.country);
  return out;
}

/** IPv6 in networks of /48. One that several countries share is unknown, because nobody can say which it is. */
export function coarse(rows: Row[]): { ranges: Range[]; shared: Set<number> } {
  const parts = new Map<number, string>();
  const ranges: Range[] = [];
  const part = (unit: number, country: string) => {
    const was = parts.get(unit);
    parts.set(unit, was === undefined || was === country ? country : "ZZ");
  };
  for (const r of rows) {
    if (!r.v6) continue;
    let { from, to } = r;
    if (r.cutFrom) part(from, r.country);
    if (r.cutTo && !(r.cutFrom && from === to)) part(to, r.country);
    if (r.cutFrom) from++;
    if (r.cutTo) to--;
    from = Math.max(from, SIX_FROM);
    to = Math.min(to, SIX_TO);
    if (from <= to) ranges.push({ from, to, country: r.country });
  }
  const shared = new Set<number>();
  for (const [unit, country] of parts) {
    if (unit < SIX_FROM || unit > SIX_TO) continue;
    if (country === "ZZ") shared.add(unit);
    ranges.push({ from: unit, to: unit, country });
  }
  ranges.sort((a, b) => a.from - b.from);
  return { ranges: merge(ranges), shared };
}

const SUB = 65_536;
/** `upper`: /32 networks, with a country or the number of an entry of `lower`. `lower`: that number and the next 16 bits. */
export function twoSteps(ranges: Range[]): { upper: Range[]; lower: Range[] } {
  const upper: Range[] = [];
  const lower: Range[] = [];
  let open = -1;
  let number = 0;
  const split = (net: number, from: number, to: number, country: string) => {
    if (net !== open) {
      open = net;
      number++;
      // 65535 is left out: its addresses would reach 255.255.255.255, which nginx takes for "no address".
      if (number > 65_534) throw new Error("more divided IPv6 networks than there are numbers");
      upper.push({ from: net, to: net, country: number.toString(16).padStart(4, "0") });
    }
    add(lower, number * SUB + from, number * SUB + to, country);
  };
  for (const { from, to, country } of ranges) {
    let [a, b] = [Math.floor(from / SUB), Math.floor(to / SUB)];
    const [start, end] = [from % SUB, to % SUB];
    if (a === b && (start !== 0 || end !== SUB - 1)) {
      split(a, start, end, country);
      continue;
    }
    if (start !== 0) split(a++, start, SUB - 1, country);
    const tail = end !== SUB - 1 ? b-- : -1;
    if (a <= b) add(upper, a, b, country);
    if (tail >= 0) split(tail, 0, end, country);
  }
  return { upper, lower };
}

export type Maps = { four: Range[]; upper: Range[]; lower: Range[] };
function find(ranges: Range[], at: number): string {
  let [low, high] = [0, ranges.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    const r = ranges[middle];
    if (!r) break;
    if (at < r.from) high = middle - 1;
    else if (at > r.to) low = middle + 1;
    else return r.country;
  }
  return "";
}
/** What nginx answers with these maps: an IPv4 address, or the number of a /48. Empty: unknown. */
export function answer(m: Maps, six: boolean, at: number): string {
  if (!six) return find(m.four, at);
  const net = find(m.upper, Math.floor(at / SUB));
  return /^[0-9a-f]{4}$/.test(net)
    ? find(m.lower, Number.parseInt(net, 16) * SUB + (at % SUB))
    : net;
}

/** Asks the finished maps about every row: its first, its last and one address in between. The answer must be the row's country, and may
 *  be "unknown" only for a /48 that several countries share and for what is no public address. Returns the rows that are unknown. */
export function verify(m: Maps, rows: Row[], shared: ReadonlySet<number>): number {
  let unknown = 0;
  for (const r of rows) {
    let known = true;
    for (const at of [r.from, Math.floor((r.from + r.to) / 2), r.to]) {
      const got = answer(m, r.v6, at);
      const free = r.v6 && (at < SIX_FROM || at > SIX_TO || shared.has(at));
      const want = r.country === "ZZ" || free ? "" : r.country;
      if (got !== want) throw new Error("the finished map gives another country than the file");
      if (got === "") known = false;
    }
    if (!known && r.v6 && r.country !== "ZZ") unknown++;
  }
  return unknown;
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

/** `lines` makes them one after the other: all of them at once would be the largest thing in memory. */
export function convert(
  csv: string,
  limits = LIMITS,
): { lines: () => Iterable<string>; summary: string } {
  const rows = parse(csv);
  Bun.gc(true);
  if (rows.length < limits.rows) throw new Error(`only ${rows.length} rows`);
  const four: Range[] = [];
  let six = 0;
  for (const { v6, from, to, country } of rows) {
    if (v6) six++;
    else add(four, from, to, country);
  }
  const countries = new Set(four.map((r) => r.country)).size;
  if (countries < limits.countries) throw new Error(`only ${countries} countries`);
  const unknown = unknownShare(four);
  if (unknown > limits.unknown)
    throw new Error(`${(unknown * 100).toFixed(1)}% of the public IPv4 addresses have no country`);
  const { ranges, shared } = coarse(rows);
  if (ranges.length === 0) throw new Error("no IPv6 networks");
  const maps = { four, ...twoSteps(ranges) };
  const unsure = verify(maps, rows, shared);
  return {
    *lines() {
      for (const [kind, list] of [
        [4, four],
        [6, maps.upper],
        [7, maps.lower],
      ] as const)
        for (const r of list) yield `${kind} ${v4Text(r.from)}-${v4Text(r.to)} ${r.country}`;
    },
    summary:
      `${rows.length} rows, ${countries} countries, and every row gives its own country. IPv4: ${four.length} ranges; ` +
      `${(unknown * 100).toFixed(2)}% of the public addresses are unknown. IPv6: ${ranges.length} ranges in ${maps.upper.length} and ` +
      `${maps.lower.length} entries; ${shared.size} networks of /48 are shared by several countries, and so ${unsure} of ${six} rows ` +
      `(${((unsure / Math.max(six, 1)) * 100).toFixed(2)}%) are unknown`,
  };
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
    const out = Bun.stdout.writer();
    let part = "";
    for (const line of lines()) {
      part += `${line}\n`;
      if (part.length > 1_000_000) {
        out.write(part);
        await out.flush();
        part = "";
      }
    }
    out.write(part);
    await out.end();
    console.error(summary);
  } catch (e) {
    console.error(`no country map: ${e instanceof Error ? e.message : "unknown error"}`);
    process.exit(1);
  }
}
