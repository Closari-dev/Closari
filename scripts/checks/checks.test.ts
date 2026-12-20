import { describe, expect, test } from "bun:test";
import { nginxHeaders } from "../../apps/site/security-headers.mjs";
import { bannedIn } from "./check-banned-words.ts";
import { coverageOf } from "./check-coverage.ts";
import { imageErrors, tsDepErrors } from "./check-deps.ts";
import { multiplierViolations } from "./check-multiplier.ts";
import { copyHits } from "./check-site-copy.ts";

describe("multiplier rule (I11)", () => {
  test("flags multiplier arithmetic outside PriceMath", () => {
    expect(
      multiplierViolations("src/X.sol", "uint256 p = price * uiMultiplier / 1e18;"),
    ).toHaveLength(1);
    expect(multiplierViolations("src/X.sol", "x = a / day.multiplierSnapshot;")).toHaveLength(1);
  });
  test("flags evasive forms", () => {
    for (const l of [
      "price*uiMultiplier/1e18",
      "FixedPointMathLib.mulDiv(price, uiMultiplier, 1e18)",
      "price.mulWad(day.multiplierSnapshot)",
      "p ** mult",
    ])
      expect(multiplierViolations("src/X.sol", l)).toHaveLength(1);
  });
  test("allows assignments, comparisons, comments and PriceMath", () => {
    expect(multiplierViolations("src/X.sol", "day.multiplierSnapshot = mult;")).toHaveLength(0);
    expect(
      multiplierViolations("src/X.sol", "if (t.newUIMultiplier() != mult) revert X();"),
    ).toHaveLength(0);
    expect(multiplierViolations("src/X.sol", "// price * multiplier / 1e18")).toHaveLength(0);
    expect(
      multiplierViolations(
        "src/lib/PriceMath.sol",
        "return share8 * int256(multiplierWad) / 1e18;",
      ),
    ).toHaveLength(0);
  });
});

describe("banned words", () => {
  test("splits identifiers and finds banned words", () => {
    expect(bannedIn("function placeBet() external {}")).toEqual(["bet"]);
    expect(bannedIn('const label = "Expected yield";')).toEqual(["yield"]);
    expect(bannedIn("uint256 betweenTicks; // alphabet")).toEqual([]);
    expect(bannedIn('error RiskFree(); string s = "binary option";')).toEqual([
      "risk-free",
      "binary option",
    ]);
  });
});

describe("coverage", () => {
  test("sums src files only", () => {
    const lcov = [
      "SF:src/A.sol",
      "LF:10",
      "LH:10",
      "BRF:4",
      "BRH:4",
      "end_of_record",
      "SF:test/mocks/M.sol",
      "LF:10",
      "LH:0",
      "BRF:2",
      "BRH:0",
      "end_of_record",
      "SF:src/vendor/V.sol",
      "LF:5",
      "LH:0",
      "end_of_record",
    ].join("\n");
    expect(coverageOf(lcov)).toEqual({ lines: 1, branches: 1, files: ["src/A.sol"] });
  });
});

describe("dependency lock: ts and images", () => {
  const lock = { "drizzle-orm": "0.45.4", viem: "2.58.4" };
  test("a declared version must match the lock and be installed at it", () => {
    const pkgs = [
      {
        path: "packages/db/package.json",
        deps: { "drizzle-orm": "0.45.4", viem: "2.58.4" },
        strict: true,
      },
      { path: "apps/site/package.json", deps: { viem: "2.58.3", react: "19.0.0" }, strict: false },
    ];
    expect(tsDepErrors(lock, pkgs, (n) => (n === "viem" ? "2.58.4" : "0.45.3"))).toEqual([
      "apps/site/package.json: viem is 2.58.3, lock has 2.58.4",
      "drizzle-orm: installed 0.45.3, lock has 0.45.4",
    ]);
  });
  test("a strict workspace may not use an unlocked package; workspace packages are exempt", () => {
    const pkgs = [
      {
        path: "apps/api/package.json",
        deps: { hono: "4.13.27", "@closari/core": "workspace:*" },
        strict: true,
      },
    ];
    expect(tsDepErrors(lock, pkgs, () => "0.45.4")).toContain(
      "apps/api/package.json: hono is not in DEPENDENCIES.lock",
    );
  });
  test("each pinned image appears verbatim in its files and no other tag of it does", () => {
    const images = {
      timescale: { ref: "timescale/timescaledb:2.32.3-pg16@sha256:aa", files: ["a.yml", "b.yml"] },
    };
    const files: Record<string, string> = {
      "a.yml": "image: timescale/timescaledb:2.32.3-pg16@sha256:aa",
      "b.yml": "image: timescale/timescaledb:latest-pg16",
    };
    expect(imageErrors(images, (f) => files[f])).toEqual([
      "b.yml: timescale (timescale/timescaledb:2.32.3-pg16@sha256:aa) is missing",
      "b.yml: unpinned timescale/timescaledb reference timescale/timescaledb:latest-pg16",
    ]);
  });
});

describe("site copy check", () => {
  test("flags a word in a string, not in a comment", () => {
    const h = copyHits("a.tsx", 'const x = "Earn more"; // earn');
    expect(h).toHaveLength(1);
    expect(h[0]).toMatchObject({ hit: "earn", line: 1 });
  });
  test("flags JSX text", () => {
    expect(copyHits("a.jsx", "const p = <p>No odds here</p>;").map((h) => h.hit)).toEqual(["odds"]);
  });
  test("flags a phrase in a template", () => {
    const src = ["const t = `a rate of return ", "$", "{x}`;"].join("");
    expect(copyHits("a.ts", src).map((h) => h.hit)).toEqual(["rate of return"]);
  });
  test("ignores identifiers and plain code", () => {
    expect(copyHits("a.ts", "function f(){ return 1 }")).toEqual([]);
    expect(copyHits("a.ts", "const returns = 1;")).toEqual([]);
  });
  test("skips className values and module specifiers", () => {
    expect(copyHits("a.tsx", 'const i = <i className="bet" />;')).toEqual([]);
    expect(copyHits("a.ts", 'import x from "./earn";')).toEqual([]);
  });
});

describe("site copy check, hyphens and attributes", () => {
  test("hyphenated and prefixed words hit", () => {
    expect(copyHits("a.ts", 'const a = "high-yield";')[0]?.hit).toBe("yield");
    expect(copyHits("a.ts", 'const a = "no-odds";')[0]?.hit).toBe("odds");
    expect(copyHits("a.ts", 'const a = "$earn";')[0]?.hit).toBe("earn");
    expect(copyHits("a.ts", 'const a = "risk-free";')[0]?.hit).toBe("risk-free");
  });
  test("attribute strings are scanned, className is not", () => {
    expect(copyHits("a.tsx", 'const a = <input placeholder="your odds" />;')).toHaveLength(1);
    expect(copyHits("a.tsx", 'const a = <b aria-label="guaranteed" />;')).toHaveLength(1);
  });
  test("template middle and tail are scanned", () => {
    const src = ["const t = `a ", "$", "{x} partner ", "$", "{y} wagers`;"].join("");
    expect(copyHits("a.ts", src).map((h) => h.hit)).toEqual(["partner", "wagers"]);
  });
});

describe("nginxHeaders", () => {
  test("refuses values that are unsafe inside an nginx string", () => {
    for (const v of ['a"b', "a\\b", "a$b"]) expect(() => nginxHeaders({ X: v })).toThrow();
    expect(nginxHeaders({ X: "ok 'v'" })).toBe("add_header X \"ok 'v'\" always;");
  });
});
