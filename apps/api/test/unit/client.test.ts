import { describe, expect, test } from "bun:test";
import { clientInfo, inCidrs, rateIdOf } from "../../src/client.ts";

const cfg = {
  trustedProxyCidrs: ["127.0.0.1/32", "::1/128", "10.0.0.0/8"],
  countryHeader: "x-closari-country",
  regionHeader: "x-closari-region",
  asnHeader: "x-closari-asn",
};
const req = (h: Record<string, string>) => new Request("http://x/v1/geo", { headers: h });

describe("client identity (D42)", () => {
  test("CIDR matching for v4, v6 and mapped v4", () => {
    expect(inCidrs("10.1.2.3", ["10.0.0.0/8"])).toBe(true);
    expect(inCidrs("11.0.0.1", ["10.0.0.0/8"])).toBe(false);
    expect(inCidrs("::1", ["::1/128"])).toBe(true);
    expect(inCidrs("::ffff:127.0.0.1", ["127.0.0.1/32"])).toBe(true);
    expect(inCidrs("2001:db8::1", ["2001:db8::/32"])).toBe(true);
  });
  test("headers from a trusted proxy are used", () => {
    const c = clientInfo(
      req({
        "x-real-ip": "203.0.113.9",
        "x-closari-country": "de",
        "x-closari-region": "de-by",
        "x-closari-asn": "AS64500",
      }),
      "127.0.0.1",
      cfg,
    );
    expect(c).toEqual({
      ip: "203.0.113.9",
      country: "DE",
      region: "DE-BY",
      asn: "64500",
      trusted: true,
      apiKey: null,
    });
  });
  test("headers from anyone else are ignored", () => {
    const c = clientInfo(
      req({ "x-real-ip": "203.0.113.9", "x-closari-country": "JP" }),
      "198.51.100.7",
      cfg,
    );
    expect([c.ip, c.country, c.trusted]).toEqual(["198.51.100.7", null, false]);
  });
  test("an API key is read from Authorization: Bearer cls_…", () => {
    const key = `cls_${"a".repeat(43)}`;
    expect(clientInfo(req({ authorization: `Bearer ${key}` }), "1.2.3.4", cfg).apiKey).toBe(key);
    expect(clientInfo(req({ authorization: "Bearer nope" }), "1.2.3.4", cfg).apiKey).toBe(
      "invalid",
    );
    // The scheme is case-insensitive; the key is not.
    for (const scheme of ["bearer", "BEARER", "BeArEr"])
      expect(clientInfo(req({ authorization: `${scheme} ${key}` }), "1.2.3.4", cfg).apiKey).toBe(
        key,
      );
    expect(
      clientInfo(req({ authorization: `Bearer ${key.toUpperCase()}` }), "1.2.3.4", cfg).apiKey,
    ).toBe("invalid");
    expect(clientInfo(req({ authorization: "Basic abc" }), "1.2.3.4", cfg).apiKey).toBeNull();
  });
  test("rate identity: IPv4 as is, IPv6 by /64, mapped IPv4 as IPv4", () => {
    expect(rateIdOf("2001:db8:1:2::1")).toBe(rateIdOf("2001:db8:1:2:ffff::9"));
    expect(rateIdOf("2001:db8:1:2::1")).not.toBe(rateIdOf("2001:db8:1:3::1"));
    expect(rateIdOf("::ffff:10.1.2.3")).toBe(rateIdOf("10.1.2.3"));
    expect(rateIdOf("10.1.2.3")).not.toBe(rateIdOf("10.1.2.4"));
  });
  test("X-Forwarded-For is never used; a malformed X-Real-IP falls back to the peer", () => {
    const c = clientInfo(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }), "127.0.0.1", cfg);
    expect(c.ip).toBe("127.0.0.1");
    expect(clientInfo(req({ "x-real-ip": "not an ip" }), "127.0.0.1", cfg).ip).toBe("127.0.0.1");
  });
});
