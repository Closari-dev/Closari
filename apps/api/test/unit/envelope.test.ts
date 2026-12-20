import { describe, expect, test } from "bun:test";
import { decodeCursor, enc, encodeCursor } from "../../src/envelope.ts";
import {
  ApiError,
  badRequestFrom,
  errorBody,
  httpStatus,
  STATUS,
  toApiError,
} from "../../src/errors.ts";

describe("envelope and errors", () => {
  test("cursors round-trip and are opaque", () => {
    const c = encodeCursor({ b: 12, l: 3 });
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor<{ b: number; l: number }>(c)).toEqual({ b: 12, l: 3 });
    expect(() => decodeCursor("%%%")).toThrow(ApiError);
  });
  test("D30 encoders", () => {
    expect(enc.big(2n ** 70n)).toBe("1180591620717411303424");
    expect(enc.ts(new Date(1_795_640_400_000))).toBe(1_795_640_400);
    expect(enc.ts("2026-11-25 21:00:00+00")).toBe(1_795_640_400);
    expect(enc.ts(null)).toBeNull();
  });
  test("error bodies and statuses follow §8.7; unknown errors never leak their text", () => {
    expect(STATUS.GEO_BLOCKED).toBe(451);
    expect(errorBody(new ApiError("NOT_FOUND"))).toEqual({
      error: { code: "NOT_FOUND", message: "Nothing was found for this request." },
    });
    const e = toApiError(new Error("postgres://user:secret@host"));
    expect([e.code, e.message.includes("secret")]).toEqual(["INTERNAL", false]);
  });
  test("WebSocket-only codes never become an HTTP status; every REST status is a real one", () => {
    expect(STATUS.STREAM_BACKPRESSURE).toBe(1013);
    expect(httpStatus("STREAM_BACKPRESSURE")).toBe(503);
    for (const code of Object.keys(STATUS) as (keyof typeof STATUS)[])
      expect(httpStatus(code)).toBeGreaterThanOrEqual(400);
  });
  test("badRequestFrom names the first field", () => {
    expect(badRequestFrom([{ path: ["a", 0, { key: "b" }], message: "bad" }]).details).toEqual({
      field: "a.0.b",
      issue: "bad",
    });
    expect(badRequestFrom(undefined).details).toEqual({ field: null, issue: "invalid" });
  });
});
