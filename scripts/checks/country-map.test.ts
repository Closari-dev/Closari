// The country map's converter (infra/shared-host/production/country). The rest of it needs systemd and nginx: rehearse.sh runs that.
import { describe, expect, test } from "bun:test";
import {
  answer,
  coarse,
  convert,
  type Maps,
  parse,
  type Range,
  release,
  twoSteps,
  unknownShare,
  unpack,
  verify,
} from "../../infra/shared-host/production/country/convert.ts";

const all = { rows: 1, countries: 1, unknown: 1 };
const lines = (csv: string) => [...convert(csv, all).lines()];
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
      "6 32.1.6.32-32.1.6.32 CH",
      "6 42.1.4.248-42.1.4.249 DE",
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
    expect(lines(csv).length).toBe(3);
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

/** The number of the /48 in which an address is. */
const unit = (a: number, b: number, c = 0) => (a * 65_536 + b) * 65_536 + c;

describe("IPv6", () => {
  const rows = parse(
    [
      "2001:db8::,2001:db8:0:7fff:ffff:ffff:ffff:ffff,DE",
      "2001:db8:0:8000::,2001:db8:0:ffff:ffff:ffff:ffff:ffff,FR",
      "2001:db8:1::,2001:db8:1:0:ffff:ffff:ffff:ffff,IT",
      "2001:db8:2::,2001:db8:3:ffff:ffff:ffff:ffff:ffff,JP",
    ].join("\n"),
  );
  const net = unit(0x2001, 0xdb8);
  test("a /48 that two countries share is unknown; one with a single country has that one", () => {
    const { ranges, shared } = coarse(rows);
    expect([...shared]).toEqual([net]);
    expect(ranges).toEqual([
      { from: net + 1, to: net + 1, country: "IT" },
      { from: net + 2, to: net + 3, country: "JP" },
    ]);
  });

  test("a range inside one network, and one with both ends cut, lose nothing", () => {
    const cut = parse("2001:db8:0:1::,2001:db8:2:1:ffff:ffff:ffff:ffff,DE");
    expect(coarse(cut).ranges).toEqual([{ from: net, to: net + 2, country: "DE" }]);
    expect(coarse(parse("2001:db8::1,2001:db8::2,DE")).ranges).toEqual([
      { from: net, to: net, country: "DE" },
    ]);
  });

  test("only public addresses have a country, whatever the file says", () => {
    const csv = `1::,2001:db8${ff(6)},US\n3fff::,ffff${ff(7)},CH`;
    const { ranges } = coarse(parse(csv));
    expect(ranges).toEqual([
      { from: unit(0x2000, 0), to: net + 65_535, country: "US" },
      { from: unit(0x3fff, 0), to: unit(0x3fff, 0xffff, 0xffff), country: "CH" },
    ]);
  });

  test("a divided /32 gets a number, and its parts are looked up under it", () => {
    const csv = `1.0.0.0,1.0.0.255,US\n2a01:4f8::,2a01:4f8:7fff${ff(5)},DE\n2a01:4f8:8000::,2a01:4fa:0${ff(5)},FR`;
    expect(lines(csv)).toEqual([
      "4 1.0.0.0-1.0.0.255 US",
      "6 42.1.4.248-42.1.4.248 0001",
      "6 42.1.4.249-42.1.4.249 FR",
      "6 42.1.4.250-42.1.4.250 0002",
      "7 0.1.0.0-0.1.127.255 DE",
      // Two numbers in a row, one country: one line.
      "7 0.1.128.0-0.2.0.0 FR",
    ]);
  });

  test("the two steps answer as the ranges do, for any ranges", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    for (let round = 0; round < 40; round++) {
      const ranges: Range[] = [];
      let at = unit(0x2a01, random(9));
      const ends: number[] = [at];
      for (let i = 0; i < 60; i++) {
        // Sizes around a /32, starting and ending on its edges and beside them; some gaps.
        const to =
          at + [random(9), 65_535, 65_536, random(400_000), 131_071 - (at % 65_536)][random(5)] ??
          0;
        if (random(4) !== 0)
          ranges.push({ from: at, to, country: ["DE", "FR", "US"][random(3)] ?? "US" });
        at = to + 1 + (random(3) === 0 ? random(70_000) : 0);
        ends.push(to, at);
      }
      const m: Maps = { four: [], ...twoSteps(ranges) };
      for (const e of ends)
        for (const x of [e - 1, e, e + 1, e + 65_536]) {
          const want = ranges.find((r) => r.from <= x && x <= r.to)?.country ?? "";
          expect(answer(m, true, x)).toBe(want);
        }
    }
  });

  test("a map that answers one row wrong is found, also when it only says too little", () => {
    const list = parse(`1.0.0.0,1.0.0.255,US\n2a01:4f8::,2a01:4f8:7fff${ff(5)},DE`);
    const { ranges, shared } = coarse(list);
    const four = [{ from: 0x01000000, to: 0x010000ff, country: "US" }];
    const good = { four, ...twoSteps(ranges) };
    expect(verify(good, list, shared)).toBe(0);
    expect(() =>
      verify(
        { ...good, four: [{ from: 0x01000000, country: "US", to: 0x01000001 }] },
        list,
        shared,
      ),
    ).toThrow("another country");
    expect(() =>
      verify(
        { ...good, lower: [{ from: 65_536, to: 65_536 + 32_767, country: "JP" }] },
        list,
        shared,
      ),
    ).toThrow("another country");
    expect(() => verify({ ...good, upper: [] }, list, shared)).toThrow("another country");
    expect(verify({ four, ...twoSteps(coarse(rows).ranges) }, rows, coarse(rows).shared)).toBe(2);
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
