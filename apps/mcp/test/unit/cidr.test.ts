import { describe, expect, test } from "bun:test";
import { type Cidr, inCidrs, isIp, normalizeIp, parseCidr } from "../../src/http/cidr.ts";

const c = (...xs: string[]) => xs.map((x) => parseCidr(x)).filter((x): x is Cidr => x !== null);

describe("CIDRs (spec D9)", () => {
  test("isIp accepts addresses only", () => {
    for (const ok of ["203.0.113.9", "::1", "2001:db8::9", "::ffff:127.0.0.1"])
      expect(isIp(ok)).toBe(true);
    for (const bad of [
      "",
      "x",
      "1.2.3",
      "192.0.2.4, 198.51.100.8",
      "192.0.2.4:80",
      "192.0.2.256",
      "10.0.0.0/8",
    ])
      expect(isIp(bad)).toBe(false);
  });
  test("IPv4", () => {
    expect(inCidrs("127.0.0.1", c("127.0.0.1/32"))).toBe(true);
    expect(inCidrs("127.0.0.2", c("127.0.0.1/32"))).toBe(false);
    expect(inCidrs("10.1.2.3", c("10.0.0.0/8"))).toBe(true);
    expect(inCidrs("192.0.2.3", c("10.0.0.0/8"))).toBe(false);
    expect(inCidrs("203.0.113.9", c("0.0.0.0/0"))).toBe(true);
  });
  test("IPv6 and IPv4-mapped IPv6", () => {
    expect(inCidrs("::1", c("::1/128"))).toBe(true);
    expect(inCidrs("::2", c("::1/128"))).toBe(false);
    expect(inCidrs("fd00::1:2", c("fd00::/8"))).toBe(true);
    expect(normalizeIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(inCidrs("::ffff:127.0.0.1", c("127.0.0.1/32"))).toBe(true);
    expect(inCidrs("127.0.0.1", c("::1/128"))).toBe(false);
  });
  test("malformed input", () => {
    for (const s of [
      "",
      "203.0.113.4",
      "203.0.113.4/33",
      "300.1.1.1/8",
      "::1/129",
      "x/8",
      "1.2.3/8",
      "1:2:3:4:5:6:7:8:9/64",
    ]) {
      expect(parseCidr(s)).toBeNull();
    }
    expect(inCidrs("not an ip", c("0.0.0.0/0"))).toBe(false);
  });
});
