// The country map's converter (infra/shared-host/production/country). The rest of it needs systemd and nginx: rehearse.sh runs that.
import { describe, expect, test } from "bun:test";
import {
  coarse,
  convert,
  merge,
  networks,
  parse,
  release,
  treeBytes,
  unknownShare,
  unpack,
} from "../../infra/shared-host/production/country/convert.ts";

const all = { rows: 1, countries: 1, unknown: 1 };
const lines = (csv: string, budget?: number) => convert(csv, all, budget).lines;
const ff = (n: number) => ":ffff".repeat(n);

describe("the publisher's rows", () => {
  test("become ranges and networks; neighbours of one country are joined, and ZZ is left out", () => {
    expect(
      lines(
        [
          "1.0.0.0,1.0.0.255,AU",
          "1.0.1.0,1.0.3.255,AU",
          "1.0.4.0,1.0.4.255,ZZ",
          "1.0.5.0,1.0.5.255,US",
          `2001:620::,2001:620${ff(6)},CH`,
          `2a01:4f8::,2a01:4f9${ff(6)},DE`,
        ].join("\r\n"),
      ),
    ).toEqual([
      "4 1.0.0.0-1.0.3.255 AU",
      "4 1.0.5.0-1.0.5.255 US",
      "6 2001:620::/32 CH",
      "6 2a01:4f8::/31 DE",
    ]);
  });

  test("anything else stops the whole file", () => {
    for (const [csv, why] of [
      ["1.0.0.0,1.0.0.255", "first,last,country"],
      ["1.0.0.0,1.0.0.255,US;}", "first,last,country"],
      ["1.0.0.0,1.0.0.255,US,more", "first,last,country"],
      ["1.0.0.0,::1,US", "first,last,country"],
      ["1.0.0.256,1.0.1.0,US", "malformed IPv4"],
      ["1.0.0,1.0.1.0,US", "malformed IPv4"],
      ["1::2::3,1::4,US", "malformed IPv6"],
      ["1:2:3,1:2:4,US", "malformed IPv6"],
      ["1.0.1.0,1.0.0.0,US", "ends before it starts"],
      ["1.0.0.0,1.0.0.255,US\n1.0.0.128,1.0.1.0,CA", "overlaps"],
    ] as const)
      expect(() => parse(csv)).toThrow(why);
  });

  test("a file with too few rows or countries, or too many unknown addresses, is refused", () => {
    const csv =
      "1.0.0.0,126.255.255.255,US\n128.0.0.0,223.255.255.255,ZZ\n2001:620::,2001:620:0:ffff:ffff:ffff:ffff:ffff,CH";
    expect(() => convert(csv, { ...all, rows: 4 })).toThrow("only 3 rows");
    expect(() => convert(csv, { ...all, countries: 2 })).toThrow("only 1 countries");
    expect(() => convert(csv, { ...all, unknown: 0.1 })).toThrow("have no country");
    expect(convert(csv, all).lines.length).toBe(2);
  });
});

test("the unknown share counts public addresses only", () => {
  const half = 2 ** 31;
  expect(unknownShare([{ from: 0, to: 2 ** 32 - 1, country: "US" }])).toBeCloseTo(0, 9);
  expect(unknownShare([])).toBe(1);
  // The upper half without 224.0.0.0/3 is 1.5 of about 3.7 billion.
  const share = unknownShare([{ from: 0, to: half - 1, country: "US" }]);
  expect(share > 0.42 && share < 0.45).toBe(true);
});

describe("IPv6 in networks of one size", () => {
  const rows = parse(
    [
      "2001:db8::,2001:db8:0:7fff:ffff:ffff:ffff:ffff,DE",
      "2001:db8:0:8000::,2001:db8:0:ffff:ffff:ffff:ffff:ffff,FR",
      "2001:db8:1::,2001:db8:1:0:ffff:ffff:ffff:ffff,IT",
      "2001:db8:2::,2001:db8:3:ffff:ffff:ffff:ffff:ffff,JP",
    ].join("\n"),
  );
  test("one that two countries share is unknown; one with a single country has that one", () => {
    const { ranges, shared } = coarse(rows, 48);
    expect(shared).toBe(1);
    const unit = 0x20010db8 * 65_536;
    expect(ranges).toEqual([
      { from: unit + 1, to: unit + 1, country: "IT" },
      { from: unit + 2, to: unit + 3, country: "JP" },
    ]);
  });

  test("a range inside one network, and one with both ends cut, lose nothing", () => {
    const cut = parse("2001:db8:0:1::,2001:db8:2:1:ffff:ffff:ffff:ffff,DE");
    const unit = 0x20010db8 * 65_536;
    expect(coarse(cut, 48).ranges).toEqual([{ from: unit, to: unit + 2, country: "DE" }]);
    expect(coarse(parse("2001:db8::1,2001:db8::2,DE"), 48).ranges).toEqual([
      { from: unit, to: unit, country: "DE" },
    ]);
  });

  test("the networks cover exactly the ranges, for any range", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    for (let i = 0; i < 300; i++) {
      const from = random(4096);
      const to = from + random(4096 - from);
      let at = from;
      for (const n of networks([{ from, to, country: "DE" }], 12)) {
        expect(n.at).toBe(at);
        expect(n.at % 2 ** (12 - n.len)).toBe(0);
        at += 2 ** (12 - n.len);
      }
      expect(at).toBe(to + 1);
    }
  });

  test("the tree's size is that of a tree built bit by bit", () => {
    const nets = networks(
      merge([
        { from: 3, to: 9, country: "DE" },
        { from: 10, to: 10, country: "FR" },
        { from: 200, to: 255, country: "IT" },
      ]),
      8,
    );
    const nodes = new Set([""]);
    for (const n of nets)
      for (let l = 1; l <= n.len; l++) nodes.add(n.at.toString(2).padStart(8, "0").slice(0, l));
    expect(treeBytes(nets, 8)).toBe(nodes.size * 32);
  });

  test("the size decides how fine it is, and one that never fits is refused", () => {
    const csv = `1.0.0.0,1.0.0.255,US\n2001:db8:1::,2001:db8:1${ff(5)},DE\n2001:db8:2::,2001:db8:2${ff(5)},FR`;
    expect(lines(csv)).toEqual([
      "4 1.0.0.0-1.0.0.255 US",
      "6 2001:db8:1::/48 DE",
      "6 2001:db8:2::/48 FR",
    ]);
    const apart = `1.0.0.0,1.0.0.255,US\n2001:620::,2001:620${ff(6)},CH`;
    expect(() => lines(apart, 32 * 32)).toThrow("too large");
    expect(lines(apart, 33 * 32).length).toBe(2);
  });
});

describe("the publisher's page and file", () => {
  const csvSum = "a".repeat(40);
  const page = (month: string) => `
    <dt>Format</dt><dd>CSV</dd><dt>MD5SUM</dt><dd class="small">${"c".repeat(32)}</dd>
    <dt>SHA1SUM</dt>
    <dd class="small">${csvSum}</dd> <a href='https://download.db-ip.com/free/dbip-country-lite-${month}.csv.gz' class='btn'>
    <dt>Format</dt><dd>MMDB</dd><dt>SHA1SUM</dt><dd class="small">${"b".repeat(40)}</dd>
    <a href='https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz'>`;
  const now = new Date("2026-12-23T00:00:00Z");

  test("the CSV's own sum and address are taken, on the publisher's host only", () => {
    expect(release(page("2026-12"), now)).toEqual({
      url: "https://download.db-ip.com/free/dbip-country-lite-2026-12.csv.gz",
      sha1: csvSum,
    });
    expect(() =>
      release(page("2026-12").replaceAll("download.db-ip.com", "db-ip.example"), now),
    ).toThrow("changed");
    expect(() => release(page("2026-12").replace(csvSum, "none"), now)).toThrow("changed");
  });

  test("an old file, or one of the future, is refused; last month's is fine, also over a new year", () => {
    expect(() => release(page("2026-09"), now)).toThrow("2026-09");
    expect(() => release(page("2027-01"), now)).toThrow("2027-01");
    expect(release(page("2026-12"), new Date("2027-01-04T00:00:00Z")).sha1).toBe(csvSum);
  });

  test("the sum may be of the packed or the unpacked file, and any other is refused", () => {
    const text = "1.0.0.0,1.0.0.255,US\n";
    const gz = Bun.gzipSync(new TextEncoder().encode(text));
    const sum = (b: string | Uint8Array) => new Bun.CryptoHasher("sha1").update(b).digest("hex");
    expect(unpack(gz, sum(gz))).toBe(text);
    expect(unpack(gz, sum(text))).toBe(text);
    expect(() => unpack(gz, csvSum)).toThrow("SHA-1");
  });
});
