import { describe, expect, test } from "bun:test";
import { envReader, isPostgresUrl, ServiceConfigError } from "../src/env.ts";
import { safeErrorText } from "../src/errors.ts";

describe("envReader", () => {
  test("reads values and collects every problem", () => {
    const r = envReader({ A: " 5 ", B: "x", C: "true", D: "12", E: "0x12" });
    expect(r.int("A", 1)).toBe(5);
    expect(r.int("B", 1)).toBe(1);
    expect(r.bool("C", false)).toBe(true);
    expect(r.big("D")).toBe(12n);
    expect(r.req("MISSING")).toBe("");
    r.addr("E", "0x12");
    expect(r.problems).toEqual([
      "B must be an integer ≥ 0",
      "MISSING is required",
      "E must be an address",
    ]);
  });

  test("the error names the service and never a value", () => {
    const e = new ServiceConfigError("indexer", ["DATABASE_URL is required"]);
    expect(e.message).toBe("indexer configuration: DATABASE_URL is required");
    expect(e.name).toBe("ConfigError");
  });
});

// postgres.js 4 does not refuse these: it takes what stands where the host should be, or a default, and connects there.
const MALFORMED = {
  "a port that is no number": "postgres://closari:s3cret@127.0.0.1:port/closari",
  "a slash in the password": "postgres://closari:s3cret/b@db.internal:5432/closari",
  "a slash in it after digits": "postgres://closari:12/s3cret@db.internal:5432/closari",
  "an @ and a slash in it": "postgres://closari:s3cret@12/b@db.internal:5432/closari",
  "an @, a slash and a question mark in it":
    "postgres://closari:s3cret@b/c?d@db.internal:5432/closari",
  "a question mark in it": "postgres://closari:s3cret?b@db.internal:5432/closari",
  "a hash in it": "postgres://closari:12#s3cret@db.internal:5432/closari",
  "no host": "postgres://closari:s3cret@/closari",
  "no user": "postgres://db.internal:5432/closari",
  "no database": "postgres://closari:s3cret@db.internal:5432/",
  "no scheme": "closari:s3cret@db.internal:5432/closari",
  "one slash after the scheme": "postgres:/closari:s3cret@db.internal:5432/closari",
  "another scheme": "http://closari:s3cret@db.internal:5432/closari",
  "no URL at all": "s3cret",
};

describe("a Postgres URL", () => {
  test.each(Object.entries(MALFORMED))("%s: refused, and nothing of it is shown", (_, url) => {
    expect(isPostgresUrl(url)).toBe(false);
    const r = envReader({ DATABASE_URL: url });
    r.postgres("DATABASE_URL");
    expect(r.problems).toEqual([
      "DATABASE_URL must be a postgres://user:password@host:port/database URL, with /, ?, # and @ in the password percent-encoded",
    ]);
  });

  test.each([
    "postgres://closari:s3cret@127.0.0.1:5432/closari",
    "postgresql://closari:s3cret@postgres/closari",
    "postgres://postgres@127.0.0.1:18632/postgres",
    "postgres://closari:p%2Fw%3F%23%40@[::1]:5432/closari",
    "postgres://closari:s3cret@db.internal:5432/closari?sslmode=verify-full&sslrootcert=/etc/ca.pem",
  ])("%s is taken as it is", (url) => {
    const r = envReader({ DATABASE_URL: ` ${url} ` });
    expect(r.postgres("DATABASE_URL")).toBe(url);
    expect(r.problems).toEqual([]);
  });

  test("a missing one is reported as missing, once", () => {
    const r = envReader({});
    expect(r.postgres("DATABASE_URL")).toBe("");
    expect(r.problems).toEqual(["DATABASE_URL is required"]);
  });
});

describe("a URL that a service reads from its settings", () => {
  test("no error text shows a part of it, whichever setting it is and whoever reads it", () => {
    const r = envReader({
      RPC_URL: "https://one.envtest.invalid/v2/0neS3cretKey",
      ALERT_WEBHOOK_URL: " https://two.envtest.invalid/hook/Tw0S3cretKey ",
      DATABASE_URL: "postgres://closari:Thr33S3cret@db.envtest.invalid:5432/closari",
      SITE_NOTE: "see https://four.envtest.invalid/F0urS3cretKey",
      UNREAD_URL: "https://five.envtest.invalid/F1veUnreadKey",
    });
    r.req("RPC_URL");
    r.str("ALERT_WEBHOOK_URL");
    r.postgres("DATABASE_URL");
    r.str("SITE_NOTE");
    const text = safeErrorText({
      shortMessage:
        "one.envtest.invalid/v2/0neS3cretKey two.envtest.invalid Tw0S3cretKey Thr33S3cret F0urS3cretKey F1veUnreadKey",
    });
    expect(text).not.toMatch(/0neS3|Tw0S3|Thr33|F0urS3|one\.env|two\.env/);
    expect(text).toContain("F1veUnreadKey"); // nobody read it
  });
});
