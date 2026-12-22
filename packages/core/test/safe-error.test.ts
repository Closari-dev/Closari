import { describe, expect, test } from "bun:test";
import { safeErrorText } from "../src/safe-error.ts";

describe("safeErrorText on a node's own text", () => {
  const url = "https://rpc.example.invalid/v2/k3yS3cr3tValue";

  test("a long text is cut", () => {
    const text = safeErrorText({ shortMessage: `Internal error: ${"page ".repeat(20_000)}` });
    expect(text).toStartWith("Internal error: page ");
    expect(text).toEndWith("…");
    expect(text.length).toBeLessThanOrEqual(301);
    expect(safeErrorText({ shortMessage: "y ".repeat(150) })).toBe("y ".repeat(150));
  });

  test("a URL is blanked wherever the cut falls", () => {
    for (let before = 0; before <= 320; before++) {
      const text = safeErrorText({ shortMessage: `${"-".repeat(before)} ${url} and more` });
      expect(text).not.toContain("k3y");
      expect(text).not.toContain("example");
    }
  });

  test("a long run of letters costs no time: the keeper settles between two of these", () => {
    const at = performance.now();
    safeErrorText({ shortMessage: `bad data 0x${"ab".repeat(30_000)}` });
    expect(performance.now() - at).toBeLessThan(1_000);
  }, 5_000);
});
