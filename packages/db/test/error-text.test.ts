import { describe, expect, test } from "bun:test";
import { openDb, openListener } from "../src/client.ts";
import { dbErrorText } from "../src/error-text.ts";

const thrown = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  throw new Error("nothing was thrown");
};

describe("dbErrorText", () => {
  // postgres.js 4 would take both and connect: to a host named "127.0.0.1:port", and to one named after the user and
  // the start of the password.
  test.each([
    "postgres://closari:s3cret@127.0.0.1:port/closari",
    "postgres://closari:s3cret/b@127.0.0.1:5432/closari",
  ])(
    "a malformed URL opens nothing: the error says what is expected and holds no password",
    (url) => {
      const on = { onNotify: () => {}, onClose: () => {} };
      for (const e of [thrown(() => openDb(url)), thrown(() => openListener(url, "closari", on))]) {
        expect(Bun.inspect(e)).not.toContain("closari:s3cret");
        expect(dbErrorText(e)).toStartWith(
          "database configuration: DATABASE_URL must be a postgres://",
        );
      }
    },
  );

  test("an error that holds a URL: the text is only its name and code", () => {
    const e = thrown(() => new URL("postgres://closari:s3cret@127.0.0.1:port/closari"));
    expect(Bun.inspect(e)).toContain("s3cret");
    expect(dbErrorText(e)).toBe("TypeError (ERR_INVALID_URL)");
  });

  test("Postgres's own message with its SQLSTATE; a system error by its code", () => {
    const server = Object.assign(new Error("permission denied for schema public"), {
      name: "PostgresError",
      code: "42501",
    });
    expect(dbErrorText(server)).toBe("permission denied for schema public (42501)");
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), {
      code: "ECONNREFUSED",
    });
    expect(dbErrorText(refused)).toBe("Error (ECONNREFUSED)");
  });

  test("a URL in a message is blanked; a code that is not one is left out", () => {
    const e = Object.assign(new Error("bad postgres://u:s3cret@h/x here"), {
      name: "PostgresError",
      code: "postgres://u:s3cret@h/x",
    });
    expect(dbErrorText(e)).toBe("bad <url> here");
    expect(dbErrorText(undefined)).toBe("unknown error");
    expect(dbErrorText(null)).toBe("unknown error");
  });
});
