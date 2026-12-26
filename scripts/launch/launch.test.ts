import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calendar, lmsr, strikes } from "@closari/core";
import { type Address, getAddress } from "viem";
import PINNED_FILE from "../../contracts/config/assets.8453.json";
import { CAPS } from "./caps.ts";
import {
  completeManifest,
  depositorOf,
  isPlaceholder,
  loadManifest,
  MAX_BUDGET,
  manifestNotices,
  manifestProblems,
  manifestSchema,
  NO_BACKUP,
  NO_REVIEW,
  NO_SPARE,
  type Problem,
  parseManifest,
  run,
  SCHEMA_PATH,
  schemaText,
} from "./manifest.ts";
import {
  LEAST_MARKET,
  largest,
  leastBudget,
  leastBudgets,
  MIN_BUDGET,
  poolCarries,
  poolNeeded,
  usdc,
} from "./pool.ts";
import { secretIn } from "./secrets.ts";
import {
  EXAMPLE_PATH,
  exampleJson,
  larger,
  completeJson as launchJson,
  syntheticManifest as launchManifest,
  type RawManifest,
  synthetic,
} from "./testing.ts";

/** Most cases use the larger plan, which has every kind of market; the launch's own plan has cases of its own. */
const completeJson = (): RawManifest => larger(launchJson());
const syntheticManifest = (change: (raw: RawManifest) => void = () => {}) =>
  launchManifest((raw) => {
    larger(raw);
    change(raw);
  });

// Some tests write temporary files or start a process, and a busy disk stalls those past bun's 5 seconds.
setDefaultTimeout(60_000);

const ROOT = join(import.meta.dir, "../..");
const source = (file: string) => readFileSync(join(ROOT, "contracts/src", file), "utf8");
/** A Solidity number literal: digits with underscores, and an optional exponent. */
const solidity = (literal: string): bigint => {
  const [digits = "", exponent = "0"] = literal.replaceAll("_", "").split("e");
  return BigInt(digits) * 10n ** BigInt(exponent);
};

describe("numbers copied from the contracts", () => {
  test("every one equals its constant in the Solidity source", () => {
    let read = 0;
    for (const [file, constants] of Object.entries(CAPS)) {
      const text = source(file);
      for (const [name, value] of Object.entries(constants)) {
        const m = new RegExp(`\\bconstant ${name} = ([0-9][0-9_]*(?:e[0-9]+)?);`).exec(text);
        expect([file, name, m?.[1] && solidity(m[1])]).toEqual([file, name, BigInt(value)]);
        read++;
      }
    }
    expect(read).toBe(21);
  });

  test("a template entry lies strictly between -10,000 and 10,000 bps, as in _checkBps", () => {
    expect(source("MarketFactory.sol")).toContain(
      "if (a[i] <= -10_000 || a[i] >= 10_000) revert BadTemplate();",
    );
    expect(source("lib/StrikeMath.sol")).toContain("if (bps <= -10_000) revert BadBps();");
  });

  test("the least budget: b = budget / ln(1 / 2%) reaches B_MIN, and one base unit less does not", () => {
    expect(MIN_BUDGET).toBe(3_912_024n);
    // PriorMath.liquidity in integers: lnWad(50e18) = 3.912023005428146058e18.
    const b = (budget: bigint) => (budget * 10n ** 18n) / (3_912_023_005_428_146_058n + 1n);
    expect(b(MIN_BUDGET) >= CAPS["lib/Constants.sol"].B_MIN).toBe(true);
    expect(b(MIN_BUDGET - 1n) >= CAPS["lib/Constants.sol"].B_MIN).toBe(false);
  });

  test("the largest budget: b = budget / ln 2 stays within B_MAX, and 0.01 USDC more does not", () => {
    expect(MAX_BUDGET).toBe(693_147_180_559n);
    // The cheapest outcome of a market opens at 50% at most: lnWad(2e18) = 0.693147180559945309e18.
    const b = (budget: bigint) => (budget * 10n ** 18n) / (693_147_180_559_945_309n + 1n);
    expect(b(MAX_BUDGET) <= CAPS["lib/Constants.sol"].B_MAX).toBe(true);
    expect(b(MAX_BUDGET + 10_000n) <= CAPS["lib/Constants.sol"].B_MAX).toBe(false);
  });

  test("a RANGE market is skipped as in _narrowBucket: an inner bucket under three tie bands", () => {
    expect(source("MarketFactory.sol")).toContain(
      "if (width * 10_000 < 3 * uint256(band) * uint256(int256(e[j]))) return true;",
    );
  });
});

/** One address in both accepted spellings. */
const LOWER = "0xabcdef0123456789abcdef0123456789abcdef01";
const CHECKSUMMED = getAddress(LOWER);
// Built at run time, so that no secret-shaped text stands in the repository.
const KEY = "4f".repeat(32);
const TOKEN = `aB3${"xY7z".repeat(6)}`;
const UUID = `${"3f".repeat(4)}-${"3f".repeat(2)}-4f3f-${"8f".repeat(2)}-${"3f".repeat(6)}`;
const PHRASE = `${"test ".repeat(11)}junk`;
const ABC = "abcd".repeat(2);
const SECRETS: [string, string][] = [
  ["a private key", `0x${KEY}`],
  ["a private key without 0x", KEY],
  ["a private key in capitals inside a sentence", `the key is ${KEY.toUpperCase()}, keep it`],
  ["a private key behind a hash label of another kind", `keccak256:${KEY}`],
  ["two keys in one run", KEY + KEY],
  ["a hash label before a longer run", `sha256:${KEY}ab`],
  ["a PEM key", `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`],
  ["a recovery phrase", `${"test ".repeat(11)}junk`],
  ["a URL with a user and a password", `https://user:${"pass"}@rpc.example.org`],
  ["a URL with a user only", `postgres://closari@db.example.org/closari`],
  ["a URL with a key in its path", `https://rpc.example.org/v2/${TOKEN}`],
  ["a URL with a hex key in its path", `wss://rpc.example.org/${"9c".repeat(16)}/`],
  ["a URL with a UUID key in its path", `https://rpc.example.org/${UUID}`],
  ["a URL with a lower-case token in its path", `https://rpc.example.org/${"k7m2".repeat(6)}/`],
  ["a URL with a bot token", `https://chat.example.org/bot12345678:${TOKEN}/send`],
  ["a webhook URL whose token has no digit", `https://hooks.example.org/T0/B0/${"qRsT".repeat(6)}`],
  ["a URL with a key parameter", `https://rpc.example.org/?${"api"}key=abc`],
  ["a URL with a long mixed parameter", `https://rpc.example.org/?x=${TOKEN}`],
  ["a phrase that ends with a period", `${PHRASE}.`],
  ["a phrase in quotes", `"${PHRASE}"`],
  ["a phrase in brackets", `backup (${PHRASE})`],
  [
    "a numbered phrase",
    PHRASE.split(" ")
      .map((w, i) => `${i + 1}. ${w}`)
      .join(" "),
  ],
  ["a phrase joined by dashes", PHRASE.replaceAll(" ", "-")],
  ["a phrase over lines", PHRASE.replaceAll(" ", "\r\n")],
  ["a key in a path without https://", `rpc.example.org/v2/${TOKEN}`],
  ["a user and a password without a scheme", `user:${"pass"}@db.example.org/closari`],
  ["a webhook without a scheme", `hooks.example.org/services/T00/B00/${"qRsT".repeat(6)}`],
  ["a key in the host name", `https://${"9c".repeat(16)}.rpc.example.org`],
  ["a 16-character key in a path", `https://rpc.example.org/v2/${"k7m2".repeat(4)}`],
  ["a lower-case token with dashes", `https://rpc.example.org/${"k7m2-".repeat(5)}x`],
  ["a key after a #", `https://rpc.example.org/#${TOKEN}`],
  ["a 32-digit hex key alone", "9c".repeat(16)],
  ["a mixed-case token alone", TOKEN],
  ["a mixed-case token in a sentence", `the token (${TOKEN}), rotated weekly`],
  ["a base64 key alone", `${"aB3+xY7/".repeat(5)}qR==`],
  ["a mixed-case token without a digit alone", "qRsT".repeat(8)],
  ["a private key cut in two", `${"4f".repeat(16)} ${"4f".repeat(16)}`],
  ["an explorer's key alone", "K7M2Q9".repeat(6)],
  ["a password in a copy target", `closari:${"pass"}@backup.example.net:/srv/closari`],
  ["a password behind a scheme", `sftp:closari:${"pass"}@backup.example.net:/srv/closari`],
  ["a key as the user of a copy target", `sftp:${TOKEN}@backup.example.net:/srv/closari`],
  ["a user with symbols, like a password", `sftp:${"pa$s!"}@backup.example.net:/srv/closari`],
  ["a password behind a scheme without a path", `sftp:${"pass"}@backup.example.net`],
  // One row per rule that no other rule covers: letters and digits stand in blocks here, unlike in most keys.
  ["a UUID of few letters", `${ABC}-1111-4111-a111-${"1".repeat(12)}`],
  ["groups that start with a digit", ["7", "8", "9", "1"].map((n) => `${n}abcd`).join("-")],
  ["one long group that starts with a digit", `${ABC}${ABC}-3${ABC}`],
  ["a 16-character key in blocks in a path", `https://rpc.example.org/v2/${ABC}12345678`],
  ["a 16-character key in blocks in the host name", `https://${ABC}12345678.rpc.example.org`],
  ["a lower-case token in a path", `https://hooks.example.org/T0/B0/${"abcd".repeat(5)}`],
  ["a mixed token in blocks in a path", `https://rpc.example.org/A${ABC}-B${ABC}-12345678`],
];
const PLAIN = [
  "sha256:".concat(KEY),
  synthetic(0x11),
  "RPC_8453",
  "https://explorer.example.org/v2/api?chainid=8453",
  "https://example.org/reports/2027-02-01-closari-external-review-final",
  `https://explorer.example.org/address/${getAddress(`0x${"ab".repeat(20)}`)}`,
  "the seed multisig's own USDC, moved from the treasury in one transfer after the vote",
  LOWER,
  CHECKSUMMED,
  `${LOWER}, ${CHECKSUMMED}`,
  "2027-02-17",
  "2027-02-17T14:30:00Z",
  "2027Q1",
  "100000000000000000000000",
  "RPC_URL_SECONDARY",
  "VITE_WALLETCONNECT_PROJECT_ID",
  "CLOSARI_RPC_8453_ARCHIVE_URL",
  "WALLETCONNECTPROJECTID",
  "Alchemy",
  "QuickNode, archive plan",
  "Chainstack (dedicated node, Frankfurt)",
  "Hetzner AX102, FSN1-DC14",
  "hetzner-fsn1-dc14-ax102",
  "Amazon Web Services eu-central-1",
  "s3.eu-central-1.amazonaws.com",
  "Backblaze B2 eu-central-003, bucket closari-backups",
  "MaxMind GeoLite2-Country",
  "MaxMind-GeoLite2-Country",
  "GitHub/GitLab/CircleCI",
  "https://dev.maxmind.com/geoip/geolite2-free-geolocation-data",
  "https://creativecommons.org/licenses/by-sa/4.0/",
  "CC-BY-SA-4.0",
  "BUSL-1.1",
  "PagerDuty, then Better Stack",
  "on-call: ops@example.org",
  "closari@backup.example.net",
  "closari@backup.example.net:/srv/closari",
  "sftp:closari@backup.example.net:/srv/closari",
  "weekly to rsync:closari@backup.example.net:/srv/closari, encrypted",
  "@example_ops on Telegram",
  "https://social.example.org/@example",
  "https://rpc.example.org:8545",
];

describe("secrets", () => {
  test.each(SECRETS)("%s is refused, and the reason never repeats it", (_, value) => {
    const why = secretIn(value);
    expect(why).toBeString();
    for (const part of [
      KEY,
      KEY.toUpperCase(),
      TOKEN,
      UUID,
      "k7m2",
      "qRsT",
      "K7M2",
      "pass@",
      "9c9c",
      "junk",
      "abc",
    ])
      expect(why).not.toContain(part);
  });
  test("names, addresses, labelled hashes and plain links are not secrets", () => {
    for (const v of PLAIN) expect([v, secretIn(v)]).toEqual([v, null]);
  });
  test("nor is the text of a manifest, spaced or not", () => {
    for (const json of [exampleJson(), completeJson()])
      for (const indent of [0, 2]) expect(secretIn(JSON.stringify(json, null, indent))).toBeNull();
    expect(secretIn(readFileSync(EXAMPLE_PATH, "utf8"))).toBeNull();
  });
});

/** What the schema says about a changed manifest, one "item: reason" line per fault. */
const faultsOf = (change: (raw: RawManifest) => void): string => {
  const raw = completeJson();
  change(raw);
  try {
    parseManifest(raw);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};

describe("shape", () => {
  const rows: [string, (m: RawManifest) => void, string][] = [
    ["an unknown section", (m) => (m.tokenSupply = "1"), "manifest: unknown key tokenSupply"],
    ["an unknown field", (m) => (m.clsr.supply = "1"), "clsr: unknown key supply"],
    ["a missing section", (m) => delete m.timelock, "timelock: is missing"],
    ["a missing field", (m) => delete m.deployer, "deployer: is missing"],
    ["a section of the wrong kind", (m) => (m.pool = []), "pool: must be an object"],
    ["another chain", (m) => (m.chain.id = 1), "chain.id: must be 8453"],
    [
      "no Sourcify",
      (m) => (m.chain.verification.sourcify = false),
      "chain.verification.sourcify: ",
    ],
    ["a dedicated host", (m) => (m.service.host = "dedicated"), 'service.host: must be "shared"'],
    ["a short address", (m) => (m.deployer = "0x1234"), "deployer: must be an address"],
    [
      "a wrong checksum",
      (m) => (m.assets.NVDA.clFeed = "0x379ec4F7C378F34a1B47E4F3cbeBCbAC3E8E9F15"),
      "assets.NVDA.clFeed: must be an address, checksummed or all lower case",
    ],
    [
      "the zero address",
      (m) => (m.deployer = synthetic(0)),
      "deployer: must not be the zero address",
    ],
    [
      "a zero signer",
      (m) => (m.multisigs.owner.owners[1] = synthetic(0)),
      "multisigs.owner.owners[1]: must not be the zero address",
    ],
    [
      "a holder that is no address",
      (m) => (m.clsr.holder = "treasury"),
      "clsr.holder: must be an address",
    ],
    [
      "an amount as a number",
      (m) => (m.bounties.close = 2_000_000),
      "bounties.close: must be a whole",
    ],
    [
      "an amount with a point",
      (m) => (m.bounties.close = "2.5"),
      "bounties.close: must be a whole",
    ],
    ["a negative amount", (m) => (m.bounties.close = "-1"), "bounties.close: must be a whole"],
    ["an amount in hex", (m) => (m.bounties.close = "0x10"), "bounties.close: must be a whole"],
    [
      "an amount above uint96",
      (m) => (m.assets.NVDA.budgetAbove = "9".repeat(29)),
      "assets.NVDA.budgetAbove: must be a whole",
    ],
    [
      "an opening amount of zero",
      (m) => (m.pool.openingAmount = "0"),
      "pool.openingAmount: must be a whole",
    ],
    ["a fraction of a bp", (m) => (m.fees.baseFeeBps = 12.5), "fees.baseFeeBps: must be a whole"],
    ["bps in quotes", (m) => (m.fees.baseFeeBps = "50"), "fees.baseFeeBps: must be a whole"],
    ["a negative fee", (m) => (m.fees.baseFeeBps = -1), "fees.baseFeeBps: must be a whole"],
    [
      "a pool that may back no market",
      (m) => (m.pool.limits.maxBudgetBps = 0),
      "pool.limits.maxBudgetBps: must be a whole number, 1 or more",
    ],
    [
      "a pool that may reserve nothing",
      (m) => (m.pool.limits.maxReservedBps = 0),
      "pool.limits.maxReservedBps: must be a whole number, 1 or more",
    ],
    [
      "an explorer's key where the name of its variable belongs",
      (m) => (m.chain.verification.explorerApiKeyEnv = "K7M2Q9".repeat(6)),
      "chain.verification.explorerApiKeyEnv: looks like a key",
    ],
    [
      "no signature needed",
      (m) => (m.multisigs.owner.threshold = 0),
      "multisigs.owner.threshold: must be a whole number, 1 or more",
    ],
    ["two tiers", (m) => (m.staking.tiers = ["1", "2"]), "staking.tiers: must be three amounts"],
    [
      "a day that does not exist",
      (m) => (m.launchDate = "2027-02-30"),
      "launchDate: must be a date",
    ],
    [
      "a fifth quarter",
      (m) => (m.calendar.quarters = ["2027Q5"]),
      "calendar.quarters[0]: must be a",
    ],
    [
      "a lower-case ticker",
      (m) => (m.assets.nvda = m.assets.NVDA),
      "assets.nvda: must be a ticker",
    ],
    [
      "another licence",
      (m) => (m.signoffs.licence.spdx = "GPL-3.0"),
      "signoffs.licence.spdx: must be",
    ],
    [
      "a hash without its label",
      (m) => (m.signoffs.replay.reportHash = "b2".repeat(6)),
      'signoffs.replay.reportHash: must be "sha256:"',
    ],
    [
      "a link for a host name",
      (m) => (m.service.domains.api = "https://api.example.org"),
      "service.domains.api: must be a host name",
    ],
    [
      "an explorer without TLS",
      (m) => (m.chain.verification.explorerUrl = "http://e.example.org"),
      "chain.verification.explorerUrl: must be an https URL",
    ],
    ["an empty text", (m) => (m.service.hotSpare = ""), "service.hotSpare: must be a text"],
    [
      "a value where a variable's name belongs",
      (m) => (m.chain.rpcEnv = "https://rpc.example.org"),
      "chain.rpcEnv: must be the name of an environment variable",
    ],
  ];
  test.each(rows)("%s is one fault", (_, change, line) => {
    const lines = faultsOf(change).split("\n  ").slice(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(line);
  });

  test("the complete manifest parses, and a checksummed or lower-case address is accepted", () => {
    expect(faultsOf(() => {})).toBe("");
    expect(
      faultsOf((m) => {
        m.assets.NVDA.clFeed = m.assets.NVDA.clFeed.toLowerCase();
      }),
    ).toBe("");
  });

  test("a variable's name may be long, with digits or without", () => {
    for (const name of ["CLOSARI_RPC_8453_ARCHIVE_URL", "WALLETCONNECTPROJECTID"])
      expect(faultsOf((m) => (m.chain.rpcEnv = name))).toBe("");
  });

  test("a variable's name with an underscore is not taken for a key in its field, nor in the file's text", () => {
    for (const name of [
      "WALLETCONNECT_V2PROJECTID",
      "CLOSARI_RPC8453ARCHIVE_URL",
      "RPC_8453_2ND_PROVIDER_1ST_KEY",
    ]) {
      const raw = completeJson();
      raw.chain.rpcEnv = name;
      raw.service.walletConnectProjectIdEnv = name;
      expect(() => parseManifest(raw)).not.toThrow();
      for (const indent of [0, 2]) expect(secretIn(JSON.stringify(raw, null, indent))).toBeNull();
      // Elsewhere the same text may be a key.
      expect(faultsOf((m) => (m.service.hotSpare = name))).toContain(
        "service.hotSpare: looks like",
      );
      expect(secretIn(JSON.stringify({ hotSpare: name }))).toBeString();
    }
  });

  test("a key in a variable's field is refused, also behind an underscore", () => {
    for (const key of [
      `KEY_${"K7M2Q9".repeat(6)}`,
      PHRASE.toUpperCase().replaceAll(" ", "_"),
      `KEY_${KEY.toUpperCase()}`,
      TOKEN,
      `KEY_${TOKEN}`,
    ]) {
      expect(faultsOf((m) => (m.chain.rpcEnv = key))).toContain("\n  chain.rpcEnv: looks like a");
      expect(secretIn(JSON.stringify({ rpcEnv: key }))).toBeString();
    }
  });

  test("the reason names a variable only where the manifest has a field for one", () => {
    const url = `https://rpc.example.org/v2/${TOKEN}`;
    for (const value of [url, TOKEN]) {
      const spare = faultsOf((m) => (m.service.hotSpare = value));
      expect(spare).toContain("leave it out, or reword it if it is none");
      expect(spare).not.toContain("variable");
      const variable = faultsOf((m) => (m.chain.rpcEnv = value));
      expect(variable).toMatch(
        /rpcEnv: looks like .*; name the environment variable that holds it/,
      );
    }
    const explorer = faultsOf((m) => (m.chain.verification.explorerUrl = url));
    expect(explorer).toMatch(
      /explorerUrl: looks like .*; name the environment variable that holds it/,
    );
  });

  test("every fault is named at once, each on its own line", () => {
    const text = faultsOf((m) => {
      m.deployer = "0x1";
      delete m.timelock;
      m.extra = 1;
    });
    expect(text.split("\n").slice(1).sort()).toEqual([
      "  deployer: must be an address, checksummed or all lower case",
      "  manifest: unknown key extra",
      "  timelock: is missing",
    ]);
  });

  test("a secret fails wherever it stands, also next to other faults, and is never repeated", () => {
    const places: [string, (m: RawManifest, v: string) => void, string][] = [
      ["a text", (m, v) => (m.service.hotSpare = v), "service.hotSpare"],
      [
        "a text next to a placeholder",
        (m, v) => (m.service.backupTarget = `REPLACE ${v}`),
        "service.backupTarget",
      ],
      ["an address field", (m, v) => (m.deployer = v), "deployer"],
      ["a list", (m, v) => (m.multisigs.owner.owners[0] = v), "multisigs.owner.owners[0]"],
      ["$schema", (m, v) => (m.$schema = v), "$schema"],
      [
        "a manifest with another fault",
        (m, v) => {
          m.service.hotSpare = v;
          delete m.timelock;
        },
        "service.hotSpare",
      ],
      [
        "a section with an unknown key",
        (m, v) => {
          m.pool.extra = 1;
          m.service.hotSpare = v;
        },
        "service.hotSpare",
      ],
    ];
    for (const [place, put, item] of places)
      for (const value of [`0x${KEY}`, `https://rpc.example.org/v2/${TOKEN}`]) {
        const text = faultsOf((m) => put(m, value));
        expect([place, text.includes(`\n  ${item}: looks like `)]).toEqual([place, true]);
        expect(text).not.toContain(KEY);
        expect(text).not.toContain(TOKEN);
      }
  });

  test("a secret under an unknown key fails as one, and is not repeated", () => {
    const text = faultsOf((m) => (m.service.relayer.privateKey = `0x${KEY}`));
    expect(text).toContain("\n  service.relayer: unknown key privateKey");
    expect(text).not.toContain(KEY);
  });

  test("a secret used as a key is refused and hidden", () => {
    for (const change of [
      (m: RawManifest) => (m[KEY] = 1),
      (m: RawManifest) => (m.assets[KEY] = m.assets.NVDA),
    ]) {
      const text = faultsOf(change);
      expect(text).toContain("(hidden)");
      expect(text).not.toContain(KEY);
    }
  });
});

describe("reading the file", () => {
  const withFile = <T>(text: string, use: (path: string) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "closari-launch-"));
    try {
      const path = join(dir, "manifest.json");
      writeFileSync(path, text);
      return use(path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("a file's faults are the parse's", () => {
    withFile(JSON.stringify({ ...completeJson(), extra: 1 }), (path) =>
      expect(() => loadManifest(path)).toThrow(
        "the launch manifest has faults:\n  manifest: unknown key extra",
      ),
    );
  });

  test("a file that is missing or is not JSON is refused, and its text is not repeated", () => {
    expect(() => loadManifest(join(ROOT, "no-such-manifest.json"))).toThrow(/cannot read .*ENOENT/);
    withFile(`{ "deployer": 0x${KEY} }`, (path) => {
      let text = "";
      try {
        loadManifest(path);
      } catch (e) {
        text = (e as Error).message;
      }
      expect(text).toStartWith("the launch manifest has faults:\n  manifest: looks like a private");
      expect(text).toContain("\n  manifest: is not valid JSON");
      expect(text).not.toContain(KEY);
    });
    withFile("{", (path) =>
      expect(() => loadManifest(path)).toThrow(
        "the launch manifest has faults:\n  manifest: is not valid JSON",
      ),
    );
  });

  /** The faults of a file: the complete manifest with one piece of its text replaced. */
  const faultsOfText = (from: string, to: string): string => {
    const text = JSON.stringify(completeJson());
    expect(text.split(from)).toHaveLength(2);
    return withFile(
      text.replace(from, () => to),
      (path) => {
        try {
          loadManifest(path);
          return "";
        } catch (e) {
          return (e as Error).message;
        }
      },
    );
  };

  test("a secret that JSON.parse would drop is found in the file's text", () => {
    const deployer = `"deployer":"${synthetic(0x11)}"`;
    const text = faultsOfText(deployer, `"deployer":"0x${KEY}",${deployer}`);
    expect(text).toContain("\n  manifest: looks like a private key");
    expect(text).toContain("\n  deployer: is given twice");
    expect(text).not.toContain(KEY);
  });

  test("a key given twice in one object is refused at every level, also in another spelling", () => {
    const faults = (from: string, to: string) => faultsOfText(from, to).split("\n  ").slice(1);
    const delay = '"delaySeconds":172800';
    expect(faults(delay, `"delaySeconds":172800,${delay}`)).toEqual([
      "timelock.delaySeconds: is given twice",
    ]);
    expect(faults(delay, `"\\u0064elaySeconds" : 1,${delay}`)).toEqual([
      "timelock.delaySeconds: is given twice",
    ]);
    expect(faults('"assets":{', '"assets":{"NVDA":{"token":"REPLACE"},')).toEqual([
      "assets.NVDA: is given twice",
    ]);
    expect(faults('"launchDate":', '"calendar":{"quarters":[]},"launchDate":')).toEqual([
      "calendar: is given twice",
    ]);
  });

  test("a key given twice inside a list is named by its place, next to every other fault", () => {
    const text = faultsOfText('"owners":["0x31', '"owners":[{"a":[1,2]},{"b":1,"b":2},"0x31');
    expect(text.split("\n  ").slice(1)).toEqual([
      "multisigs.owner.owners[1].b: is given twice",
      "multisigs.owner.owners: must be a list of addresses",
    ]);
  });

  test("a key's name inside a text is not a second key", () => {
    const by = '"licence":{"spdx":"BUSL-1.1","by":"Example signer"';
    const quoting = by.replace("Example signer", () => 'the \\"by\\": field, {date}: \\\\');
    expect(faultsOfText(by, quoting)).toBe("");
  });

  test("a file that holds something else than an object is refused", () => {
    for (const text of ["null", "[]", '"REPLACE"'])
      expect(() => withFile(text, loadManifest)).toThrow("manifest: must be an object");
  });

  test("a byte-order mark, as Windows editors add it, is accepted", () => {
    const text = `\uFEFF${JSON.stringify(completeJson())}`;
    expect(withFile(text, loadManifest).chain.id).toBe(8453);
  });
});

/** Budgets that open every market whatever the template, and a pool for them: a changed value is then the only problem. */
const roomy = (m: RawManifest) => {
  m.canary = { budgetAbove: "400000000", budgetRange: "400000000" };
  for (const a of Object.values(m.assets) as RawManifest[])
    Object.assign(a, { budgetAbove: "2000000000", budgetRange: "2000000000" });
  m.pool.openingAmount = "1000000000000";
};
const roomyManifest = (change: (raw: RawManifest) => void) =>
  syntheticManifest((raw) => {
    roomy(raw);
    change(raw);
  });
const problemsOf = (change: (raw: RawManifest) => void): Problem[] =>
  manifestProblems(roomyManifest(change));

/** The paths of every placeholder in a JSON value, walked without the module's own code. */
const placeholders = (v: unknown, at = ""): string[] => {
  if (typeof v === "string") return v.includes("REPLACE") ? [at] : [];
  if (typeof v !== "object" || v === null) return [];
  return Object.entries(v).flatMap(([k, x]) => placeholders(x, at ? `${at}.${k}` : k));
};

describe("the example", () => {
  test("parses, and its problems are exactly its placeholders, all for the team, in section order", () => {
    const example = loadManifest(EXAMPLE_PATH);
    // Its opening amount is enough for the launch day and for the budgets after it, which are the same.
    expect(manifestProblems(example).filter((p) => p.later)).toEqual([]);
    const problems = manifestProblems(example).filter((p) => !p.later);
    const expected = placeholders(exampleJson());
    expect(expected.length).toBeGreaterThan(40);
    expect(problems.map((p) => p.item).sort()).toEqual([...expected].sort());
    for (const p of problems) {
      expect(p.owner).toBe("team");
      expect(p.what).toMatch(/^not filled in: .{8,}/);
    }
    const order = Object.keys(manifestSchema.shape);
    const sections = problems.map((p) => order.indexOf(p.item.split(".")[0] ?? ""));
    expect(sections).toEqual([...sections].sort((a, b) => a - b));
    expect(sections).not.toContain(-1);
  });

  test("covers every blocking team item of spec §10.2 that is a value", () => {
    const items = manifestProblems(loadManifest(EXAMPLE_PATH)).map((p) => p.item);
    const rows: Record<string, string[]> = {
      "Fee split sign-off": ["signoffs.feeSplit.by"],
      Licence: ["signoffs.licence.by"],
      "Halt time sign-off": ["signoffs.halt.by"],
      "Launch volBps and fee values": ["signoffs.launchValues.by"],
      "Multisig signers, deployment and thresholds": [
        "multisigs.owner.address",
        "multisigs.owner.owners",
        "multisigs.owner.threshold",
        "multisigs.guardian.owners",
      ],
      "Legal review, geo source and its licence": [
        "signoffs.legal.by",
        "signoffs.legal.geofenceSource",
        "signoffs.legal.geofenceLicence",
      ],
      "External review, or a launch accepted without one": ["signoffs.externalReview.by"],
      "Replay report on the launch window": [
        "signoffs.replay.reportHash",
        "signoffs.replay.windowEnd",
      ],
      "Production domains": ["service.domains.site", "service.domains.api", "service.domains.mcp"],
      "RPC providers": ["service.rpcProviders.primary", "service.rpcProviders.secondary"],
      "Host switch-over, and a launch accepted without a hot spare": [
        "signoffs.hostSwitchOver.by",
        "signoffs.reducedOperations.by",
      ],
      "Alert routes, uptime provider, backup target": [
        "service.alerts.onCall",
        "service.alerts.uptimeProvider",
        "service.backupTarget",
      ],
      "Real-wallet test run": ["signoffs.realWalletTest.by"],
    };
    for (const [row, wanted] of Object.entries(rows))
      expect([row, wanted.filter((w) => !items.includes(w))]).toEqual([row, []]);
  });

  test("is the launch of 2026-12-30: six stocks, one market each, 2 USDC a market, 100 USDC from the team", () => {
    const m = loadManifest(EXAMPLE_PATH);
    // The names stand in the pinned file and in the example, and nowhere else in the tools.
    expect(Object.keys(m.assets)).toEqual(PINNED_FILE.tickers);
    expect(Object.keys(m.assets)).toHaveLength(6);
    expect(m.template).toEqual({ strikeBps: [0], edgeBps: [] });
    expect(m.canary).toEqual({ budgetAbove: "2000000", budgetRange: "2000000" });
    for (const { budgetAbove } of Object.values(m.assets)) expect(budgetAbove).toBe("2000000");
    expect(m.bounties).toEqual({ close: "20000", batch: "10000", listing: "10000" });
    expect(m.pool.bountyFund).toBe("5000000");
    expect(m.pool.limits).toMatchObject({ maxBudgetBps: 500, maxReservedBps: 2_000 });
    expect(m.pool.depositCap).toBe("10000000000"); // 10,000 USDC, the team's 100 included
    expect(m.pool.openingAmount).toBe("100000000");
    expect(m.pool.depositor).toBeUndefined(); // the treasury multisig
    expect(m.timelock.setupDate).toBe("2026-12-29");
    expect(m.launchDate).toBe("2026-12-30");
    expect(m.signoffs.externalReview).toMatchObject({ accepted: NO_REVIEW });
    // Filled in with a sign-off for each blank, the example itself can launch: its dates fit each other.
    const raw = launchJson();
    for (const key of ["timelock", "launchDate", "calendar"]) raw[key] = exampleJson()[key];
    raw.fees = exampleJson().fees;
    for (const signoff of Object.values(raw.signoffs) as RawManifest[]) signoff.date = "2026-12-26";
    raw.signoffs.replay.windowEnd = "2026-12-23";
    expect(manifestProblems(parseManifest(raw))).toEqual([]);
  });

  test("a $CLSR that is not launched yet is not a problem, but its staking deployer is needed", () => {
    const items = manifestProblems(loadManifest(EXAMPLE_PATH)).map((p) => p.item);
    expect(items.filter((i) => i.startsWith("clsr.") || i.startsWith("staking."))).toEqual([
      "clsr.stakingDeployer",
    ]);
  });
});

const LAUNCHED = {
  token: synthetic(0x71),
  holder: synthetic(0x72),
  tiers: ["1000000000000000000000", "10000000000000000000000", "100000000000000000000000"],
};
/** The other launch order: $CLSR exists before the deploy. */
const launched = (m: RawManifest) => {
  Object.assign(m.clsr, { token: LAUNCHED.token, holder: LAUNCHED.holder });
  m.staking.tiers = [...LAUNCHED.tiers];
};

const PINNED: { assets: RawManifest } = PINNED_FILE;

/** The zeros of 18 decimals: `1${E18}` is 1 $CLSR. */
const E18 = "0".repeat(18);

describe("rules", () => {
  test("a complete manifest has no problem, with $CLSR launched or not", () => {
    expect(problemsOf(() => {})).toEqual([]);
    expect(problemsOf(launched)).toEqual([]);
    // Without that room, only the raise is still to come.
    expect(manifestProblems(syntheticManifest()).map((p) => [p.item, p.later])).toEqual([
      ["pool.openingAmount", true],
    ]);
  });

  test("a value on its bound is allowed", () => {
    expect(
      problemsOf((m) => {
        m.timelock = {
          launchDelaySeconds: 3_600,
          delaySeconds: 2_592_000,
          setupDate: "2027-02-10",
          finalDelayBy: "2027-03-03",
        };
        Object.assign(m.fees, { baseFeeBps: 200, rampMaxBps: 500 });
        m.fees.launchPeriod = { baseFeeBps: 200, endDate: "2027-03-03" };
        m.bounties = { close: "5000000", batch: "5000000", listing: "5000000" };
        m.pool.limits = { maxBudgetBps: 500, maxReservedBps: 5_000, exitFeeBps: 100 };
        m.template = {
          strikeBps: [-9_950, -300, -200, -100, 0, 100, 200, 9_999],
          edgeBps: [-9_999, -6_000, -3_000, 0, 3_000, 6_000, 9_999],
        };
        Object.assign(m.assets.NVDA, { tieBandBps: 25, volBps: 25 });
        Object.assign(m.assets.TSLA, { tieBandBps: 200, volBps: 2_000 });
        m.canary = { budgetAbove: "391202301", budgetRange: "391202301" };
        m.multisigs.owner.threshold = 5;
        m.pool.depositCap = "0";
        m.pool.openingAmount = "10000000000000";
        m.pool.depositor = synthetic(0x21);
        m.signoffs.halt.date = "2027-02-17";
        m.staking.tiers = ["1000000000000000000", "1000000000000000001", "1000000000000000002"];
      }),
    ).toEqual([]);
    expect(problemsOf((m) => (m.timelock.launchDelaySeconds = 172_800))).toEqual([]);
    expect(problemsOf((m) => (m.timelock.setupDate = "2027-02-17"))).toEqual([]);
    expect(problemsOf((m) => (m.template.strikeBps = []))).toEqual([]);
    expect(problemsOf((m) => (m.template.edgeBps = []))).toEqual([]);
  });

  const team = "team" as const;
  const tooling = "tooling" as const;
  type Row = [string, (m: RawManifest) => void, string, RegExp, Problem["owner"]];
  const rows: Row[] = [
    // multisigs
    [
      "a signer shared by owner and guardian, whatever its case",
      (m) => {
        m.multisigs.owner.owners[0] = CHECKSUMMED;
        m.multisigs.guardian.owners[3] = LOWER;
      },
      "multisigs.guardian.owners",
      new RegExp(`shares a signer with the owner multisig: ${LOWER}`),
      team,
    ],
    [
      "one multisig in both roles",
      (m) => (m.multisigs.guardian.address = m.multisigs.owner.address),
      "multisigs.guardian.address",
      /owner multisig/,
      team,
    ],
    [
      "a signer listed twice",
      (m) => (m.multisigs.treasury.owners[2] = m.multisigs.treasury.owners[0]),
      "multisigs.treasury.owners",
      /twice/,
      team,
    ],
    [
      "a signer listed twice in two spellings",
      (m) => m.multisigs.treasury.owners.push(LOWER, CHECKSUMMED),
      "multisigs.treasury.owners",
      /twice/,
      team,
    ],
    [
      "more signatures than signers",
      (m) => (m.multisigs.treasury.threshold = 4),
      "multisigs.treasury.threshold",
      /4 .*3 signers/,
      team,
    ],
    [
      "one signature for the owner multisig",
      (m) => (m.multisigs.owner.threshold = 1),
      "multisigs.owner.threshold",
      /2 or more/,
      team,
    ],
    [
      "one signature for the treasury multisig",
      (m) => (m.multisigs.treasury.threshold = 1),
      "multisigs.treasury.threshold",
      /2 or more/,
      team,
    ],
    [
      "a multisig among its own signers",
      (m) => {
        m.multisigs.treasury.address = CHECKSUMMED;
        m.multisigs.treasury.owners[1] = LOWER;
      },
      "multisigs.treasury.owners",
      /its own signer/,
      team,
    ],
    [
      "the deployer as a signer",
      (m) => {
        m.deployer = CHECKSUMMED;
        m.multisigs.owner.owners[2] = LOWER;
      },
      "multisigs.owner.owners",
      /the deployer/,
      team,
    ],
    [
      "the staking deployer as a signer",
      (m) => {
        m.clsr.stakingDeployer = CHECKSUMMED;
        m.multisigs.treasury.owners[0] = LOWER;
      },
      "multisigs.treasury.owners",
      /the staking deployer/,
      team,
    ],
    [
      "the deployer as the owner multisig",
      (m) => {
        m.deployer = CHECKSUMMED;
        m.multisigs.owner.address = LOWER;
      },
      "multisigs.owner.address",
      /a deployer's address/,
      team,
    ],
    [
      "the staking deployer as the treasury multisig",
      (m) => {
        m.clsr.stakingDeployer = CHECKSUMMED;
        m.multisigs.treasury.address = LOWER;
      },
      "multisigs.treasury.address",
      /a deployer's address/,
      team,
    ],
    [
      "a stock token in place of $CLSR",
      (m) => {
        launched(m);
        m.clsr.token = (Object.values(m.assets)[0] as { token: string }).token;
      },
      "clsr.token",
      /stock token of this launch/,
      team,
    ],
    [
      "the owner multisig as a guardian signer",
      (m) => {
        m.multisigs.owner.address = CHECKSUMMED;
        m.multisigs.guardian.owners[0] = LOWER;
      },
      "multisigs.guardian.owners",
      /the owner multisig as a signer/,
      team,
    ],
    // chain and services
    [
      "one variable for both RPCs",
      (m) => (m.chain.rpcSecondaryEnv = m.chain.rpcEnv),
      "chain.rpcSecondaryEnv",
      /differ from chain\.rpcEnv/,
      team,
    ],
    [
      "an explorer without the variable of its key",
      (m) => (m.chain.verification.explorerUrl = "https://explorer.example.org/api"),
      "chain.verification.explorerApiKeyEnv",
      /together/,
      team,
    ],
    [
      "an explorer's key variable without the explorer",
      (m) => (m.chain.verification.explorerApiKeyEnv = "EXPLORER_API_KEY"),
      "chain.verification.explorerUrl",
      /together/,
      team,
    ],
    [
      "one webhook for critical alerts and warnings",
      (m) => (m.service.alerts.warnWebhookEnv = m.service.alerts.criticalWebhookEnv),
      "service.alerts.warnWebhookEnv",
      /differ from service\.alerts\.criticalWebhookEnv/,
      team,
    ],
    // timelock
    [
      "a launch delay one second under an hour",
      (m) => (m.timelock.launchDelaySeconds = 3_599),
      "timelock.launchDelaySeconds",
      /3600 \(1 hour\) to 172800 \(48 hours\)/,
      team,
    ],
    [
      "no launch delay",
      (m) => (m.timelock.launchDelaySeconds = 0),
      "timelock.launchDelaySeconds",
      /3600/,
      team,
    ],
    [
      "a launch delay one second over 48 hours",
      (m) => (m.timelock.launchDelaySeconds = 172_801),
      "timelock.launchDelaySeconds",
      /172800/,
      team,
    ],
    [
      "a final delay due a day before the end of the launch period",
      (m) => (m.timelock.finalDelayBy = "2027-03-02"),
      "timelock.finalDelayBy",
      /must be 2027-03-03, 14 days after the launch date, 2027-02-17/,
      team,
    ],
    [
      "a final delay due 22 days after the setup",
      (m) => (m.timelock.finalDelayBy = "2027-03-04"),
      "timelock.finalDelayBy",
      /must be 2027-03-03, /,
      team,
    ],
    [
      "a setup after the launch date",
      (m) => (m.timelock.setupDate = "2027-02-18"),
      "timelock.setupDate",
      /after the launch date, 2027-02-17/,
      team,
    ],
    [
      "a delay one second under 48 hours",
      (m) => (m.timelock.delaySeconds = 172_799),
      "timelock.delaySeconds",
      /172800/,
      team,
    ],
    [
      "a delay one second over 30 days",
      (m) => (m.timelock.delaySeconds = 2_592_001),
      "timelock.delaySeconds",
      /2592000/,
      team,
    ],
    [
      "a delay in milliseconds",
      (m) => (m.timelock.delaySeconds = 172_800_000),
      "timelock.delaySeconds",
      /2592000/,
      team,
    ],
    // $CLSR and staking
    [
      "a staking deployer that is the deployer, whatever its case",
      (m) => {
        m.deployer = CHECKSUMMED;
        m.clsr.stakingDeployer = LOWER;
      },
      "clsr.stakingDeployer",
      /differ from the deployer/,
      team,
    ],
    [
      "a token without a holder",
      (m) => {
        launched(m);
        m.clsr.holder = null;
      },
      "clsr.holder",
      /together/,
      team,
    ],
    [
      "a holder without a token",
      (m) => (m.clsr.holder = LAUNCHED.holder),
      "clsr.token",
      /together/,
      team,
    ],
    [
      "a launched token without tiers",
      (m) => {
        launched(m);
        m.staking.tiers = null;
      },
      "staking.tiers",
      /clsr\.token/,
      team,
    ],
    [
      "tiers that do not rise",
      (m) => {
        launched(m);
        m.staking.tiers = [`1${E18}`, `3${E18}`, `2${E18}`];
      },
      "staking.tiers",
      /rise/,
      team,
    ],
    [
      "two equal tiers, also before the token exists",
      (m) => (m.staking.tiers = [`1${E18}`, `1${E18}`, `2${E18}`]),
      "staking.tiers",
      /rise/,
      team,
    ],
    [
      "tiers in whole $CLSR",
      (m) => (m.staking.tiers = ["1000", "10000", "100000"]),
      "staking.tiers",
      /1000000000000000000 /,
      team,
    ],
    [
      "a lowest tier one base unit under 1 $CLSR",
      (m) => (m.staking.tiers = ["999999999999999999", `1${E18}`, `2${E18}`]),
      "staking.tiers",
      /1000000000000000000 /,
      team,
    ],
    // fees and bounties
    [
      "a base fee above the cap",
      (m) => (m.fees.baseFeeBps = 201),
      "fees.baseFeeBps",
      /201 .*200/,
      team,
    ],
    [
      "a ramp above the cap",
      (m) => (m.fees.rampMaxBps = 501),
      "fees.rampMaxBps",
      /501 .*500/,
      team,
    ],
    [
      "a launch-period fee above the base fee",
      (m) => (m.fees.launchPeriod.baseFeeBps = 51),
      "fees.launchPeriod.baseFeeBps",
      /above the base fee, 50/,
      team,
    ],
    [
      "a launch period that ends 15 days after the launch",
      (m) => (m.fees.launchPeriod.endDate = "2027-03-04"),
      "fees.launchPeriod.endDate",
      /must be 2027-03-03, 14 days after the launch date, 2027-02-17/,
      team,
    ],
    [
      "a launch period that ends 13 days after the launch",
      (m) => (m.fees.launchPeriod.endDate = "2027-03-02"),
      "fees.launchPeriod.endDate",
      /must be 2027-03-03, /,
      team,
    ],
    [
      "a close bounty above 5 USDC",
      (m) => (m.bounties.close = "5000001"),
      "bounties.close",
      /5000000/,
      team,
    ],
    [
      "a batch bounty above 5 USDC",
      (m) => (m.bounties.batch = "5000001"),
      "bounties.batch",
      /5000000/,
      team,
    ],
    [
      "a listing bounty above 5 USDC",
      (m) => (m.bounties.listing = "5000001"),
      "bounties.listing",
      /5000000/,
      team,
    ],
    // pool
    [
      "a market budget above the pool cap",
      (m) => (m.pool.limits.maxBudgetBps = 501),
      "pool.limits.maxBudgetBps",
      /500/,
      team,
    ],
    [
      "reserves above the pool cap",
      (m) => (m.pool.limits.maxReservedBps = 5_001),
      "pool.limits.maxReservedBps",
      /5000/,
      team,
    ],
    [
      "an exit fee above the pool cap",
      (m) => (m.pool.limits.exitFeeBps = 101),
      "pool.limits.exitFeeBps",
      /100/,
      team,
    ],
    [
      "an opening amount above 10,000,000 USDC, as an amount with 18 decimals is",
      (m) => Object.assign(m.pool, { openingAmount: "10000000000001", depositCap: "0" }),
      "pool.openingAmount",
      /10000000000000/,
      team,
    ],
    [
      "a deposit cap that leaves no room beside the team's money",
      (m) => (m.pool.depositCap = m.pool.openingAmount),
      "pool.depositCap",
      /leaves no room.*or 0 for no deposits but the team's/,
      team,
    ],
    [
      "a deposit cap above 10,000,000 USDC",
      (m) => (m.pool.depositCap = "10000001000000"),
      "pool.depositCap",
      /10,000,000 USDC/,
      team,
    ],
    [
      "a deposit cap with a part of a USDC",
      (m) => (m.pool.depositCap = "5000000000001"),
      "pool.depositCap",
      /whole number of USDC/,
      team,
    ],
    [
      "the deployer as the pool's depositor",
      (m) => (m.pool.depositor = synthetic(0x11)),
      "pool.depositor",
      /none of the manifest's multisigs/,
      team,
    ],
    [
      "an account that the deploy does not check as the pool's depositor",
      (m) => (m.pool.depositor = synthetic(0x24)),
      "pool.depositor",
      /can never be corrected/,
      team,
    ],
    // template
    [
      "nine strikes",
      (m) => (m.template.strikeBps = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((x) => x * 100)),
      "template.strikeBps",
      /at most 8/,
      team,
    ],
    [
      "eight edges",
      (m) => (m.template.edgeBps = [-4, -3, -2, -1, 0, 1, 2, 3].map((x) => x * 1_000)),
      "template.edgeBps",
      /at most 7/,
      team,
    ],
    [
      "a strike at -10,000 bps",
      (m) => (m.template.strikeBps = [-10_000, 1]),
      "template.strikeBps",
      /between/,
      team,
    ],
    [
      "an edge at 10,000 bps",
      (m) => (m.template.edgeBps = [1, 10_000]),
      "template.edgeBps",
      /between/,
      team,
    ],
    [
      "strikes that do not rise",
      (m) => (m.template.strikeBps = [150, -150]),
      "template.strikeBps",
      /rise/,
      team,
    ],
    ["two equal edges", (m) => (m.template.edgeBps = [150, 150]), "template.edgeBps", /rise/, team],
    [
      "strikes that can round to one tick",
      (m) => (m.template.strikeBps = [-50, -25, 25, 50, 150]),
      "template.strikeBps",
      /^-50 and -25, -25 and 25, 25 and 50 are too close/,
      team,
    ],
    [
      "a lowest strike that rounds to zero",
      (m) => (m.template.strikeBps = [-9_951, 1]),
      "template.strikeBps",
      /^-9951 rounds to zero/,
      team,
    ],
    [
      "edges too close for a 50 bps tie band",
      (m) => (m.template.edgeBps = [-150, -50, 50, 150]),
      "template.edgeBps",
      /-150 and -50, -50 and 50, 50 and 150 .*NVDA/,
      team,
    ],
    [
      "the 1.5% edges with one asset's band at 100 bps",
      (m) => (m.assets.PLTR.tieBandBps = 100),
      "template.edgeBps",
      /-150 and 150 are too close for the tie band of PLTR:/,
      team,
    ],
    [
      "a lone edge that rounds to zero",
      (m) => (m.template.edgeBps = [-9_999]),
      "template.edgeBps",
      /rounds? to zero/,
      team,
    ],
    [
      "no strike and no edge",
      (m) => (m.template = { strikeBps: [], edgeBps: [] }),
      "template",
      /at least one/,
      team,
    ],
    // assets
    ["no asset", (m) => (m.assets = {}), "assets", /at least one/, team],
    [
      "a ticker the pinned file does not have",
      (m) => (m.assets.ZZZZ = { ...m.assets.NVDA }),
      "assets.ZZZZ",
      /assets\.8453\.json/,
      tooling,
    ],
    [
      "another token than the pinned one",
      (m) => (m.assets.NVDA.token = synthetic(0x73)),
      "assets.NVDA.token",
      /0xb20000000000000000000078ee7ce2fE4908108C/i,
      tooling,
    ],
    [
      "another feed than the pinned one",
      (m) => (m.assets.NVDA.clFeed = m.assets.TSLA.clFeed),
      "assets.NVDA.clFeed",
      /0x04689a41629776563E6822F76f2e57D148d28513/i,
      tooling,
    ],
    [
      "another tick than the pinned one",
      (m) => (m.assets.NVDA.tickPrice8 = 1_000_000),
      "assets.NVDA.tickPrice8",
      /50000000/,
      tooling,
    ],
    [
      "a tie band under 25 bps",
      (m) => (m.assets.PLTR.tieBandBps = 24),
      "assets.PLTR.tieBandBps",
      /25 .*200/,
      team,
    ],
    [
      "a tie band above 200 bps",
      (m) => (m.assets.PLTR.tieBandBps = 201),
      "assets.PLTR.tieBandBps",
      /25 .*200/,
      team,
    ],
    [
      "a volatility under 25 bps",
      (m) => (m.assets.PLTR.volBps = 24),
      "assets.PLTR.volBps",
      /25 .*2000/,
      team,
    ],
    [
      "a volatility above 2,000 bps",
      (m) => (m.assets.PLTR.volBps = 2_001),
      "assets.PLTR.volBps",
      /25 .*2000/,
      team,
    ],
    // calendar and canary
    [
      "a quarter past the calendar table",
      (m) => (m.calendar.quarters = ["2027Q1", "2027Q2", "2027Q3", "2027Q4", "2028Q1"]),
      "calendar.quarters[4]",
      /2027-12-31/,
      tooling,
    ],
    [
      "a quarter that starts before the calendar table",
      (m) => m.calendar.quarters.unshift("2026Q4"),
      "calendar.quarters[0]",
      /2026-11-01/,
      tooling,
    ],
    [
      "quarters with a gap",
      (m) => (m.calendar.quarters = ["2027Q1", "2027Q3"]),
      "calendar.quarters",
      /follow each other/,
      team,
    ],
    [
      "a quarter listed twice",
      (m) => (m.calendar.quarters = ["2027Q1", "2027Q1"]),
      "calendar.quarters",
      /follow each other/,
      team,
    ],
    [
      "quarters out of order",
      (m) => (m.calendar.quarters = ["2027Q2", "2027Q1"]),
      "calendar.quarters",
      /follow each other/,
      team,
    ],
    // sign-offs
    [
      "another fee split than the code's",
      (m) => Object.assign(m.signoffs.feeSplit, { poolBps: 7_500, treasuryBps: 1_500 }),
      "signoffs.feeSplit",
      /8000.*1000.*500.*500/,
      tooling,
    ],
    [
      "an external review that is neither a report nor accepted as missing",
      (m) => delete m.signoffs.externalReview.accepted,
      "signoffs.externalReview",
      /reportHash.*accepted.*launch without an external review/,
      team,
    ],
    [
      "an external review that is both",
      (m) => (m.signoffs.externalReview.reportHash = `sha256:${"a1".repeat(32)}`),
      "signoffs.externalReview",
      /one of the two/,
      team,
    ],
    [
      "two budgets for the markets of one stock",
      (m) => (m.assets.TSLA.budgetRange = "2000000001"),
      "assets.TSLA.budgetRange",
      /must equal assets\.TSLA\.budgetAbove, 2000000000/,
      team,
    ],
    [
      "two budgets for the launch day",
      (m) => (m.canary.budgetRange = "400000001"),
      "canary.budgetRange",
      /must equal canary\.budgetAbove, 400000000/,
      team,
    ],
    [
      "a replay window that ends a day early",
      (m) => (m.signoffs.replay.windowEnd = "2027-02-09"),
      "signoffs.replay.windowEnd",
      /2027-02-10/,
      team,
    ],
    [
      "a replay window that ends a day late",
      (m) => (m.signoffs.replay.windowEnd = "2027-02-11"),
      "signoffs.replay.windowEnd",
      /2027-02-10/,
      team,
    ],
    [
      "a sign-off dated after the launch",
      (m) => (m.signoffs.legal.date = "2027-02-18"),
      "signoffs.legal.date",
      /after the launch date, 2027-02-17/,
      team,
    ],
  ];
  test.each(rows)("%s is one problem", (_, change, item, what, owner) => {
    const problems = problemsOf(change);
    expect(problems.map((p) => p.item)).toEqual([item]);
    expect(problems[0]?.what).toMatch(what);
    expect(problems[0]?.owner).toBe(owner);
  });

  test("a budget of the launch day that is above one stock's own, or opens nothing, is named for both kinds", () => {
    const both = ["canary.budgetAbove", "canary.budgetRange"];
    const above = problemsOf((m) =>
      Object.assign(m.assets.TSLA, { budgetAbove: "399999999", budgetRange: "399999999" }),
    );
    expect(above.map((p) => p.item)).toEqual(both);
    for (const p of above) expect(p.what).toMatch(/launch budget of TSLA$/);
    const small = problemsOf((m) => (m.canary = { budgetAbove: "500000", budgetRange: "500000" }));
    expect(small.map((p) => p.item)).toEqual(both);
    for (const p of small) expect(p.what).toMatch(/ is too small: .*NVDA, TSLA, PLTR$/);
    expect(small[0]?.what).toContain("under 1400000 the factory skips markets at some prices");
    expect(small[0]?.what).toContain("under 1 USDC a market has hardly any depth");
  });

  describe("the least budget of each stock", () => {
    /**
     * Budgets in base units: measured with PriorMath.raw, floorNormalize and liquidity for the template of the larger plan,
     * for a market of 100 shares. The smallest market has 1 share now, and b rises with the budget.
     */
    const MEASURED: Record<string, [vol: number, down: bigint, up: bigint, range: bigint]> = {
      NVDA: [300, 116_316_386n, 118_883_788n, 118_883_788n],
      TSLA: [380, 104_286_003n, 107_702_424n, 118_107_962n],
      SPY: [100, 271_829_856n, 269_405_894n, 271_829_856n],
      QQQ: [125, 216_701_467n, 215_772_932n, 216_701_467n],
      AAPL: [160, 174_593_629n, 174_879_247n, 174_879_247n],
      META: [220, 138_819_426n, 140_322_313n, 140_322_313n],
      AMZN: [190, 153_272_242n, 154_245_025n, 154_245_025n],
      MSFT: [140, 195_377_808n, 195_049_677n, 195_377_808n],
      GOOGL: [175, 162_807_574n, 163_462_942n, 163_462_942n],
      AMD: [320, 112_674_414n, 115_466_653n, 115_466_653n],
      PLTR: [410, 101_095_011n, 104_804_129n, 125_350_256n],
      MU: [320, 112_674_414n, 115_466_653n, 115_466_653n],
    };

    test("covers the contract's own for the exact strikes, with room for the tick", () => {
      for (const [ticker, [vol, down, up, range]] of Object.entries(MEASURED))
        for (const [bps, contract] of [
          [[-150], down],
          [[150], up],
          [[-150, 150], range],
        ] as [number[], bigint][]) {
          const least = leastBudget(bps, vol);
          const exact = (contract + 99n) / 100n;
          expect([ticker, bps, least >= exact || least === MIN_BUDGET]).toEqual([
            ticker,
            bps,
            true,
          ]);
          expect(least).toBeLessThanOrEqual(MIN_BUDGET);
        }
      // The 2% floor under every opening price is the upper bound.
      expect(leastBudget([3_000], 100)).toBe(MIN_BUDGET);
    });

    test("opens every market at every price from 50 USD on, whatever the tick does (review of 2026-12-24, L-2)", () => {
      const tick = BigInt(PINNED_FILE.tickPrice8.NVDA);
      const wad = 10n ** 18n;
      /** The shares that PriorMath.liquidity gives a market of this budget, at this price. */
      const sharesAt = (price: bigint, bps: number[], vol: number, budget: bigint): number => {
        const at = bps.map((b) => strikes.strike(price, b, tick));
        const lowest = Math.min(...lmsr.rawPrior(price, at, vol).map(Number));
        return Number(budget) / 1e6 / Math.log(1 / Math.max(lowest, 0.02));
      };
      expect(wad).toBe(CAPS["lib/Constants.sol"].PRIOR_MIN * 50n);
      for (const vol of [300, 380, 410])
        for (const bps of [[0], [-150], [150], [-150, 150]]) {
          const least = leastBudget(bps, vol);
          for (let i = 0; i < 60; i++) {
            const price = 5_000_000_000n + BigInt(i) * 337_770_007n;
            expect([bps, price, sharesAt(price, bps, vol, least) >= 1]).toEqual([bps, price, true]);
          }
        }
      // What the review measured: 0.70 USDC list PLTR near 170 USD at some prices only.
      const near = Array.from({ length: 60 }, (_, i) => 17_000_000_000n + BigInt(i) * 10_000_003n);
      const lists = near.filter((price) => sharesAt(price, [0], 410, 700_000n) >= 1).length;
      expect(lists).toBeGreaterThan(5);
      expect(lists).toBeLessThan(55);
    });

    test("is 1 USDC at least for a strike at the price, and 1.40 for the 1.5% template", () => {
      for (const vol of [100, 300, 380, 410])
        expect(leastBudget([0], vol)).toBeGreaterThanOrEqual(1_000_000n);
      expect(leastBudget([0], 300)).toBe(LEAST_MARKET);
      for (const vol of [300, 380, 410]) {
        const { budgetAbove, budgetRange } = leastBudgets(
          { strikeBps: [-150, 150], edgeBps: [-150, 150] },
          vol,
        );
        expect(largest([budgetAbove, budgetRange])).toBeGreaterThanOrEqual(1_400_000n);
      }
    });

    test("is the largest one of its markets, for each kind", () => {
      const { budgetAbove, budgetRange } = leastBudgets(
        { strikeBps: [-150, 150], edgeBps: [-150, 150] },
        410,
      );
      expect([budgetAbove, budgetRange]).toEqual([
        leastBudget([150], 410),
        leastBudget([-150, 150], 410),
      ]);
      expect(leastBudgets({ strikeBps: [], edgeBps: [] }, 410)).toEqual({
        budgetAbove: 0n,
        budgetRange: 0n,
      });
    });

    const small = (change: (m: RawManifest) => void) =>
      manifestProblems(syntheticManifest(change)).filter((p) => !p.later);
    const pltr = leastBudget([-150, 150], 410);

    test("is asked of the launch budgets and of the canary budgets, to the base unit", () => {
      expect(
        small((m) => {
          m.assets.PLTR.budgetAbove = m.assets.PLTR.budgetRange = String(pltr);
          m.canary = { budgetAbove: String(pltr), budgetRange: String(pltr) };
        }),
      ).toEqual([]);
      const problems = small((m) => {
        m.assets.PLTR.budgetAbove = m.assets.PLTR.budgetRange = String(pltr - 1n);
        m.canary = { budgetAbove: String(pltr - 1n), budgetRange: String(pltr - 1n) };
      });
      expect(problems.map((p) => [p.item, p.owner])).toEqual([
        ["assets.PLTR.budgetRange", team],
        ["canary.budgetRange", team],
      ]);
      for (const p of problems) expect(p.what).toMatch(new RegExp(`${pltr} .*PLTR$`));
    });

    test("names every stock that a canary budget is too small for", () => {
      // Enough for every ABOVE market, too little for two RANGE markets.
      const problems = small((m) => {
        m.canary = { budgetAbove: "1400000", budgetRange: "1400000" };
        m.assets.TSLA.volBps = 410;
      });
      expect(problems.map((p) => p.item)).toEqual(["canary.budgetRange"]);
      expect(problems[0]?.what).toMatch(/ TSLA, PLTR$/);
    });

    test("rises when a calmer stock or a farther strike is added", () => {
      const two = { budgetAbove: "2000000", budgetRange: "2000000" };
      const tight = (m: RawManifest) => {
        for (const asset of [m.canary, ...Object.values(m.assets)]) Object.assign(asset, two);
      };
      expect(small(tight)).toEqual([]);
      const calm = small((m) => {
        tight(m);
        m.assets.NVDA.volBps = 100;
      });
      expect(calm.map((p) => p.item)).toEqual([
        "assets.NVDA.budgetAbove",
        "assets.NVDA.budgetRange",
        "canary.budgetAbove",
        "canary.budgetRange",
      ]);
      const far = small((m) => {
        tight(m);
        m.template.strikeBps = [-150, 150, 1_500];
      });
      expect(new Set(far.map((p) => p.item))).toEqual(
        new Set([
          ...["NVDA", "TSLA", "PLTR"].map((t) => `assets.${t}.budgetAbove`),
          "canary.budgetAbove",
        ]),
      );
    });

    test("is not judged on values that are missing or wrong themselves", () => {
      for (const change of [
        (m: RawManifest) => (m.assets.PLTR.volBps = "REPLACE"),
        (m: RawManifest) => (m.assets.PLTR.volBps = 1),
        (m: RawManifest) => (m.template.edgeBps = [-150, "REPLACE"]),
        (m: RawManifest) => (m.template.edgeBps = [150, -150]),
        (m: RawManifest) => (m.template.strikeBps = [-10_000, 150]),
      ])
        expect(small(change)).toHaveLength(1);
    });
  });

  test("a budget above what the factory takes is named, for the canary too", () => {
    const over = "693147180560";
    const items = (change: (m: RawManifest) => void) =>
      problemsOf(change)
        .filter((p) => p.what.includes("above 693147180559"))
        .map((p) => p.item);
    expect(items((m) => (m.assets.PLTR.budgetAbove = over))).toEqual(["assets.PLTR.budgetAbove"]);
    expect(items((m) => (m.assets.PLTR.budgetRange = over))).toEqual(["assets.PLTR.budgetRange"]);
    expect(items((m) => (m.canary.budgetAbove = over))).toEqual(["canary.budgetAbove"]);
    expect(items((m) => (m.canary.budgetRange = over))).toEqual(["canary.budgetRange"]);
    expect(items((m) => (m.assets.PLTR.budgetAbove = "693147180559"))).toEqual([]);
  });

  // HousePool.allocate: a budget × 10,000 ≤ maxBudgetBps × the pool's value, and the day's sum the same way, for a pool that
  // has lost what it can: after the worst day, or by the marks of the stocks listed before.
  describe("the pool's opening amount", () => {
    const opening = (openingAmount: string, change: (m: RawManifest) => void = () => {}) =>
      manifestProblems(
        syntheticManifest((m) => {
          change(m);
          m.pool.openingAmount = openingAmount;
        }),
      );

    test("carries the launch day at 140 USDC a market, also after a day that cost it all it can: 4,060 USDC", () => {
      // One market under 5%: 2,800 USDC, and the 1,260 USDC of a day. For the last stock: 2,800, and two stocks' 840.
      expect(opening("4060000000").map((p) => p.later)).toEqual([true]);
      const problems = opening("4059999999");
      expect(problems.map((p) => [p.item, p.owner, p.later])).toEqual([
        ["pool.openingAmount", team, undefined],
        ["pool.openingAmount", team, true],
      ]);
      const what = problems[0]?.what;
      expect(what).toStartWith("needed at launch, for the canary budgets: ");
      expect(what).toMatch(/9 markets needs a pool of 4,060 USDC, .* and of 3,640 USDC, /);
      // Both limits stand at the contract's caps: neither is a way out.
      expect(what).not.toContain("less with a higher");
    });

    test("for the budgets after the launch day is needed later: 7,250 USDC for 250 USDC a market", () => {
      expect(opening("7250000000")).toEqual([]);
      const problems = opening("7249999999");
      expect(problems.map((p) => p.later)).toEqual([true]);
      expect(problems[0]?.what).toStartWith("needed before the budgets are raised: ");
      expect(problems[0]?.what).toMatch(/a pool of 7,250 USDC, .* and of 6,500 USDC, /);
    });

    test("holds the whole day after a worst one, also where the day's sum decides: a fourth stock needs 5,040 USDC, a fifth 6,300", () => {
      // Five stocks: a day of 2,100 USDC under 50% is 4,200, and the day before cost as much as a day can.
      const add =
        (...tickers: string[]) =>
        (m: RawManifest) => {
          for (const t of tickers)
            m.assets[t] = { ...m.assets.TSLA, ...PINNED.assets[t], volBps: 320 };
        };
      for (const [stocks, amount] of [
        [["AMD"], 5_040_000_000n],
        [["AMD", "MU"], 6_300_000_000n],
      ] as [string[], bigint][]) {
        // The two are in no pinned file of Base: only the pool's amount counts here.
        const at = (n: bigint) =>
          opening(String(n), add(...stocks)).filter(
            (p) => !p.later && !p.item.startsWith("assets."),
          );
        expect(at(amount)).toEqual([]);
        const problems = at(amount - 1n);
        expect(problems.map((p) => [p.item, p.owner])).toEqual([["pool.openingAmount", team]]);
        expect(problems[0]?.what).toContain(
          `needs a pool of ${usdc(amount)}, so that it still fits`,
        );
      }
    });

    test("is held to the day's sum where that is larger, and a limit under its cap is named as a way out", () => {
      const tight = (m: RawManifest) => {
        m.pool.limits.maxBudgetBps = 150;
        m.pool.limits.maxReservedBps = 1_000;
      };
      // 9 × 140 USDC under 10%: 12,600 USDC, and the 1,260 that the day before can have cost.
      expect(opening("13860000000", tight).map((p) => p.later)).toEqual([true]);
      const [canary] = opening("13859999999", tight);
      expect(canary?.later).toBeUndefined();
      expect(canary?.what).toContain("a higher pool.limits.maxBudgetBps, at most 500");
      expect(canary?.what).toContain("a higher pool.limits.maxReservedBps, at most 5000");
    });

    test("counts only the markets the template opens", () => {
      // Two markets a stock: a day costs 840 USDC.
      const noRange = (m: RawManifest) => (m.template.edgeBps = []);
      expect(opening("3640000000", noRange).map((p) => p.later)).toEqual([true]);
      expect(opening("3639999999", noRange)).toHaveLength(2);
    });

    test("is not judged while an amount it depends on is a placeholder", () => {
      const changes: ((m: RawManifest) => void)[] = [
        (m) => (m.pool.limits.maxBudgetBps = "REPLACE"),
        (m) => (m.pool.limits.maxReservedBps = "REPLACE"),
        (m) => (m.template.strikeBps = "REPLACE"),
        (m) => (m.template.edgeBps = "REPLACE"),
      ];
      for (const change of changes)
        expect(opening("1", change).filter((p) => p.item === "pool.openingAmount")).toEqual([]);
      const noCanary = opening("1", (m) => (m.canary.budgetAbove = "REPLACE"));
      expect(noCanary.filter((p) => p.item === "pool.openingAmount").map((p) => p.later)).toEqual([
        true,
      ]);
      expect(opening("REPLACE").map((p) => p.what)).toEqual([
        expect.stringMatching(/^not filled in: /),
      ]);
    });
  });

  describe("what a pool carries", () => {
    const template = { strikeBps: [-150, 150], edgeBps: [-150, 150] };
    const limits = { maxBudgetBps: 500, maxReservedBps: 5_000 };
    /** In the order in which the stocks join. */
    const vols = {
      ...{ NVDA: 300, TSLA: 380, PLTR: 410, AMD: 320, MU: 320, META: 220, AMZN: 190 },
      ...{ GOOGL: 175, AAPL: 160, MSFT: 140, QQQ: 125, SPY: 100 },
    };
    const carries = (usdc: number, over: object = {}) => {
      const c = poolCarries(BigInt(usdc) * 1_000_000n, { template, limits, vols, ...over });
      return [Number(c.budget) / 1e6, c.stocks.length, Number(c.cost) / 1e6];
    };
    const at = (budget: number) => ({ budget: BigInt(budget) * 1_000_000n });

    test("the table of the runbook (M8 spec §8.7)", () => {
      const spec = readFileSync(
        join(ROOT, "docs/superpowers/specs/2026-12-21-closari-m8-security-launch-design.md"),
        "utf8",
      );
      const usdc = (n: number) => n.toLocaleString("en-US");
      for (const [pool, budget] of [
        [4_060, 140],
        [6_300, 140],
        [7_250, 250],
        [11_250, 250],
        [14_500, 500],
        [22_500, 500],
        [45_000, 1_000],
        [90_000, 2_000],
      ] as const) {
        const [, stocks = 0, cost = 0] = carries(pool, at(budget));
        const share = `${Math.round((100 * cost) / pool)}%`;
        expect(spec).toContain(
          `| ${usdc(pool)} | ${usdc(budget)} | ${stocks} | ${usdc(cost)} | ${share} |`,
        );
      }
    });

    test("the launch profile: the larger plan: 140 USDC a market for three stocks, 1,260 USDC a day at most; others join later", () => {
      const stocks = (usdc: bigint) =>
        poolCarries(usdc * 1_000_000n, { template, limits, vols, ...at(140) }).stocks;
      expect(carries(4_060, { least: 3 })).toEqual([140, 3, 1_260]);
      expect(stocks(4_060n)).toEqual(["NVDA", "TSLA", "PLTR"]);
      expect(stocks(4_059n)).toEqual(["NVDA", "TSLA"]);
      expect(stocks(5_039n)).toHaveLength(3);
      expect(stocks(5_040n)).toEqual(["NVDA", "TSLA", "PLTR", "AMD"]);
      expect(stocks(6_299n)).toHaveLength(4);
      expect(stocks(6_300n)).toEqual(["NVDA", "TSLA", "PLTR", "AMD", "MU"]);
      // The smallest market has 1 share, so 140 USDC open the markets of every stock.
      expect(stocks(100_000n)).toHaveLength(Object.keys(vols).length);
    });

    test("round amounts; a budget that is too small or too large for the pool opens nothing", () => {
      expect(carries(4_059, { least: 3 })).toEqual([130, 3, 1_170]);
      expect(carries(3_219)).toEqual([130, 1, 390]); // 140 needs 3,220 for one stock
      expect(carries(3_220)).toEqual([140, 1, 420]);
      expect(carries(1_200)).toEqual([52, 1, 156]); // steps of 1 USDC under 100
      expect(carries(0)).toEqual([0, 0, 0]);
      expect(carries(3_449, at(150))).toEqual([150, 0, 0]);
    });

    test("the largest budget is the largest: one step more needs a larger pool, whatever bound decides", () => {
      const caps = { maxBudgetBps: 200, maxReservedBps: 5_000 };
      const seven = { strikeBps: [-500, -300, -150, 150, 300, 500], edgeBps: [-150, 150] };
      const twelve = { strikeBps: Array.from({ length: 12 }, (_, i) => i * 100), edgeBps: [] };
      const tight = { maxBudgetBps: 200, maxReservedBps: 300 };
      for (const [of, l] of [
        [template, limits],
        [seven, caps],
        [twelve, caps],
        [template, tight],
      ] as const)
        for (const pool of [5_000n, 110_000n, 5_000_001n])
          for (const least of [1, 3, 5]) {
            const { budget } = poolCarries(pool * 1_000_000n, {
              ...{ template: of, limits: l, vols: {}, least },
            });
            const needs = (b: bigint) => {
              const stocks = Array(least).fill({ budgetAbove: b, budgetRange: b });
              const { afterWorstDay, forLastStock } = poolNeeded(of, stocks, l);
              return largest([afterWorstDay, forLastStock]);
            };
            expect(needs(budget)).toBeLessThanOrEqual(pool * 1_000_000n);
            expect(needs(budget + 10_000_000n)).toBeGreaterThan(pool * 1_000_000n);
          }
    });

    test("the launch: six stocks at 2 USDC a market, 12 USDC a day at most, and up to 2.7 USDC a market", () => {
      const one = { strikeBps: [0], edgeBps: [] };
      const own = { maxBudgetBps: 500, maxReservedBps: 2_000 };
      const six = Object.fromEntries(
        PINNED_FILE.tickers.map((t) => [t, (PINNED_FILE.volBps as Record<string, number>)[t] ?? 0]),
      );
      const launch = (pool: bigint, budget?: bigint) =>
        poolCarries(pool, {
          ...{ template: one, limits: own, vols: six, least: 6 },
          ...(budget ? { budget } : {}),
        });
      expect(launch(100_000_000n)).toMatchObject({ budget: 2_700_000n, cost: 16_200_000n });
      expect(launch(72_000_000n, 2_000_000n)).toMatchObject({ cost: 12_000_000n });
      expect(launch(71_999_999n, 2_000_000n).stocks).toHaveLength(5);
      const day = (n: number) =>
        Array(n).fill({ budgetAbove: 2_000_000n, budgetRange: 2_000_000n });
      expect(poolNeeded(one, day(6), own)).toEqual({
        ...{ afterWorstDay: 72_000_000n, forLastStock: 70_000_000n, cost: 12_000_000n },
        forMarket: 40_000_000n,
      });
      // The seventh stock needs a pool of 84 USDC: less than the 100 that the team puts in.
      expect(poolNeeded(one, day(7), own).afterWorstDay).toBe(84_000_000n);
    });

    test("agrees with the pool that a day needs", () => {
      const all = (n: bigint) => ({ budgetAbove: n * 1_000_000n, budgetRange: n * 1_000_000n });
      expect(poolNeeded(template, [all(140n), all(140n), all(140n)], limits)).toEqual({
        afterWorstDay: 4_060_000_000n,
        forLastStock: 3_640_000_000n,
        cost: 1_260_000_000n,
        forMarket: 2_800_000_000n,
      });
      // The last stock may be the one with the small budgets: then the large ones were listed before it.
      expect(poolNeeded(template, [all(140n), all(250n)], limits).forLastStock).toBe(
        5_750_000_000n,
      );
      // An amount that does not come out even is rounded up: 130 USDC under 0.75%, and 130 USDC.
      const one = { strikeBps: [0], edgeBps: [] };
      const narrow = { ...limits, maxBudgetBps: 75 };
      expect(poolNeeded(one, [all(130n)], narrow).afterWorstDay).toBe(17_463_333_334n);
    });
  });

  /** A launch date with everything that hangs on it moved along, so that only the date is at fault. */
  const launchOn = (date: string, windowEnd: string, quarters: string[]) => (m: RawManifest) => {
    m.launchDate = date;
    for (const signoff of Object.values(m.signoffs) as RawManifest[]) signoff.date = "2026-10-01";
    m.signoffs.replay.windowEnd = windowEnd;
    m.fees.launchPeriod.endDate = calendar.isoOf(calendar.dayIdOf(date) + 14);
    m.timelock.setupDate = calendar.isoOf(calendar.dayIdOf(date) - 7);
    m.timelock.finalDelayBy = calendar.isoOf(calendar.dayIdOf(date) + 14);
    m.calendar.quarters = quarters;
  };
  const dates: [string, string, string, string[], RegExp, Problem["owner"]][] = [
    ["a Saturday", "2027-02-20", "2027-02-12", ["2027Q1"], /not a trading day/, team],
    ["an exchange holiday", "2027-02-15", "2027-02-08", ["2027Q1"], /not a trading day/, team],
    ["an early close", "2027-11-26", "2027-11-19", ["2027Q4"], /closes early/, team],
    [
      "a day outside the manifest's quarters",
      "2027-04-07",
      "2027-03-31",
      ["2027Q1"],
      /2027Q2.*calendar\.quarters/,
      team,
    ],
  ];
  test.each(dates)("launching on %s is one problem", (_, date, end, quarters, what, owner) => {
    const problems = problemsOf(launchOn(date, end, quarters));
    expect(problems.map((p) => p.item)).toEqual(["launchDate"]);
    expect(problems[0]?.what).toMatch(what);
    expect(problems[0]?.owner).toBe(owner);
  });

  test("a launch date past the calendar table is for the tooling, with its quarter", () => {
    for (const [date, end] of [
      ["2028-01-05", "2027-12-29"],
      ["2028-03-01", "2028-02-23"],
    ] as const)
      expect(problemsOf(launchOn(date, end, ["2028Q1"])).map((p) => [p.item, p.owner])).toEqual([
        ["calendar.quarters[0]", tooling],
        ["launchDate", tooling],
      ]);
  });

  test("the replay ends on the newest full trading day that is 7 days before the launch, or earlier", () => {
    // The rule of launchWindowEnd in the replay's own code.
    const rows: [string, string, string[]][] = [
      ["2027-03-02", "2027-02-23", ["2027Q1"]],
      ["2027-02-22", "2027-02-12", ["2027Q1"]], // Feb 15 is a holiday
      ["2027-12-06", "2027-11-29", ["2027Q4"]],
      ["2027-12-03", "2027-11-24", ["2027Q4"]], // Nov 26 closes early, Nov 25 is a holiday
    ];
    for (const [launch, end, quarters] of rows) {
      expect([launch, problemsOf(launchOn(launch, end, quarters))]).toEqual([launch, []]);
      const late = calendar.isoOf(calendar.dayIdOf(launch) - 7);
      if (late === end) continue;
      const problems = problemsOf(launchOn(launch, late, quarters));
      expect(problems.map((p) => p.item)).toEqual(["signoffs.replay.windowEnd"]);
      expect(problems[0]?.what).toContain(end);
    }
  });

  test("the launch day is the canary day, so its quarter is enough, whatever the delays", () => {
    // Apr 1 opens a quarter: nothing before it is needed.
    const launch = launchOn("2027-04-01", "2027-03-25", ["2027Q2"]);
    expect(problemsOf(launch)).toEqual([]);
    const longest = problemsOf((m) => {
      launch(m);
      Object.assign(m.timelock, { launchDelaySeconds: 172_800, delaySeconds: 2_592_000 });
    });
    expect(longest).toEqual([]);
  });

  test("a launch day that moves alone is refused by both dates that follow from it", () => {
    const template = loadManifest(EXAMPLE_PATH);
    const datesOf = (launchDate: string) =>
      manifestProblems({ ...template, launchDate })
        .filter((p) => /^(timelock\.finalDelayBy|fees\.launchPeriod\.endDate)$/.test(p.item))
        .map((p) => `${p.item}: ${p.what}`);
    expect(datesOf("2026-12-30")).toEqual([]);
    const after = "must be 2027-01-14, 14 days after the launch date, 2026-12-31";
    expect(datesOf("2026-12-31")).toEqual([
      `timelock.finalDelayBy: ${after}`,
      `fees.launchPeriod.endDate: ${after}`,
    ]);
  });

  test("the quarter of the setup counts from the setup day on: a launch on 2026-12-28 is possible", () => {
    // Core's table starts on 2026-11-01, inside that quarter.
    const launch = launchOn("2026-12-28", "2026-12-21", ["2026Q4", "2027Q1"]);
    expect(problemsOf(launch)).toEqual([]);
    const withSetup = (setupDate: string) =>
      problemsOf((m) => {
        launch(m);
        m.timelock.setupDate = setupDate;
        // Fourteen days after the launch, but never more than 21 after the setup.
        const latest = calendar.isoOf(calendar.dayIdOf(setupDate) + 21);
        m.timelock.finalDelayBy = latest < "2027-01-11" ? latest : "2027-01-11";
      });
    expect(withSetup("2026-12-24")).toEqual([]);
    expect(withSetup("2026-11-01")).toEqual([]);
    const [early, ...more] = withSetup("2026-10-31");
    expect(more).toEqual([]);
    expect(early).toMatchObject({ item: "calendar.quarters[0]", owner: tooling });
    expect(early?.what).toContain("2026-10-31 to 2026-12-31");
    // The quarter after it is still needed in full, and so is one before the setup.
    const later = problemsOf((m) => {
      launch(m);
      m.calendar.quarters = ["2026Q4", "2027Q1", "2027Q2", "2027Q3", "2027Q4", "2028Q1"];
    });
    expect(later.map(({ item }) => item)).toEqual(["calendar.quarters[5]"]);
  });

  test("a launch so early that the table holds no replay end for it is for the tooling", () => {
    const problems = problemsOf(launchOn("2026-11-03", "2026-10-27", ["2026Q4"]));
    expect(problems.map((p) => [p.item, p.owner])).toEqual([
      ["calendar.quarters[0]", tooling],
      ["signoffs.replay.windowEnd", tooling],
    ]);
  });

  test("so is one before it", () => {
    const problems = problemsOf((m) => {
      launchOn("2026-10-30", "2026-10-23", ["2027Q1"])(m);
    });
    expect(problems.map((p) => [p.item, p.owner])).toEqual([["launchDate", tooling]]);
  });

  test("every problem is listed at once, in section order, and rules still run next to placeholders", () => {
    const problems = problemsOf((m) => {
      m.launchDate = "REPLACE";
      m.service.domains.api = "api.REPLACE.example";
      delete m.signoffs.externalReview.accepted;
      m.canary.budgetRange = "2000000001";
      m.bounties.close = "5000001";
      m.fees.baseFeeBps = 201;
      Object.assign(m.timelock, { launchDelaySeconds: 1, delaySeconds: 1 });
      m.multisigs.owner.owners = [synthetic(0x41), "REPLACE", synthetic(0x32)];
    });
    expect(problems.map((p) => [p.item, p.owner])).toEqual([
      ["multisigs.owner.owners[1]", team],
      ["multisigs.guardian.owners", team],
      ["timelock.launchDelaySeconds", team],
      ["timelock.delaySeconds", team],
      ["fees.baseFeeBps", team],
      ["bounties.close", team],
      ["canary.budgetRange", team], // not equal to the other one
      ["canary.budgetRange", team], // above the launch budget
      ["signoffs.externalReview", team],
      ["service.domains.api", team],
      ["launchDate", team],
    ]);
  });
});

describe("the treasury's signers", () => {
  const noticesOf = (change: (m: RawManifest) => void) =>
    manifestNotices(syntheticManifest(change)).filter(({ item }) => item === "treasury signers");

  test("may be signers of the other two, and that is a notice and no fault", () => {
    expect(noticesOf(() => {})).toEqual([]);
    const change = (m: RawManifest) => {
      const [own, ...others] = m.multisigs.treasury.owners;
      const [fromOwner] = m.multisigs.owner.owners;
      m.multisigs.treasury.owners = [own, fromOwner.toLowerCase(), ...others.slice(1)];
    };
    expect(problemsOf(change)).toEqual([]);
    const [notice, ...more] = noticesOf(change);
    expect(more).toEqual([]);
    expect(notice?.notice).toMatch(/^the treasury shares 1 signer with the owner multisig: 0x/);
    expect(notice?.notice).not.toContain("Together");
  });

  test("are named when they are enough to sign for it, for each of the two", () => {
    const change = (m: RawManifest) => {
      const { owner, guardian, treasury } = m.multisigs;
      treasury.owners = [...owner.owners.slice(0, 2), guardian.owners[0]];
    };
    const notices = noticesOf(change).map(({ notice }) => notice);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatch(
      /shares 2 signers with the owner multisig: .*Together they can sign/,
    );
    expect(notices[1]).toMatch(/shares 1 signer with the guardian multisig/);
    expect(notices[1]).not.toContain("Together");
  });
});

describe("a launch without a spare keeper or an off-host backup", () => {
  const BLOCK = { by: "Example signer", date: "2027-02-12" };
  const spare = (m: RawManifest) => {
    m.service.hotSpare = "Example host on other infrastructure";
    m.service.keeper.spareFundingWei = "100000000000000000";
  };
  const items = (change: (m: RawManifest) => void) => problemsOf(change).map((p) => p.item);
  const noticesOf = (change: (m: RawManifest) => void) =>
    manifestNotices(syntheticManifest(change)).map(({ item }) => item);

  test("is complete with a named and dated acceptance of each, and a notice for each", () => {
    expect(items(() => {})).toEqual([]); // the example: no spare keeper, and accepted
    expect(noticesOf(() => {})).toEqual(["spare keeper"]);
    const both = (m: RawManifest) => {
      m.service.backupTarget = null;
      m.signoffs.reducedOperations.backup = NO_BACKUP;
    };
    expect(items(both)).toEqual([]);
    expect(noticesOf(both)).toEqual(["spare keeper", "backup"]);
    const onlyBackup = (m: RawManifest) => {
      spare(m);
      m.service.backupTarget = null;
      m.signoffs.reducedOperations = { backup: NO_BACKUP, ...BLOCK };
    };
    expect(items(onlyBackup)).toEqual([]);
    expect(noticesOf(onlyBackup)).toEqual(["backup"]);
    const [notice] = manifestNotices(syntheticManifest());
    expect(notice?.notice).toContain("Accepted by Example signer, 2027-02-12");
  });

  test("with everything in place needs no such block", () => {
    const whole = (m: RawManifest) => {
      spare(m);
      delete m.signoffs.reducedOperations;
    };
    expect(items(whole)).toEqual([]);
    expect(noticesOf(whole)).toEqual([]);
  });

  test("is refused without the acceptance, or with one for something that is there", () => {
    const [problem] = problemsOf((m) => delete m.signoffs.reducedOperations);
    expect(problem).toMatchObject({ item: "service.hotSpare", owner: "team" });
    expect(problem?.what).toContain(NO_SPARE);
    const cases: [(m: RawManifest) => void, string[]][] = [
      [(m) => (m.service.backupTarget = null), ["service.backupTarget"]],
      [spare, ["signoffs.reducedOperations.spareKeeper"]],
      [
        (m) => (m.signoffs.reducedOperations.backup = NO_BACKUP),
        ["signoffs.reducedOperations.backup"],
      ],
      [(m) => (m.service.keeper.spareFundingWei = "1"), ["service.keeper.spareFundingWei"]],
      [
        (m) => {
          spare(m);
          m.signoffs.reducedOperations = { ...BLOCK };
        },
        ["signoffs.reducedOperations"],
      ],
      [
        (m) => (m.signoffs.reducedOperations.date = "2027-02-18"),
        ["signoffs.reducedOperations.date"],
      ],
      [(m) => (m.signoffs.reducedOperations.by = "REPLACE"), ["signoffs.reducedOperations.by"]],
    ];
    for (const [change, wanted] of cases) expect(items(change)).toEqual(wanted);
  });

  test("has a name, a date and exactly these words", () => {
    for (const change of [
      (m: RawManifest) => delete m.signoffs.reducedOperations.by,
      (m: RawManifest) => delete m.signoffs.reducedOperations.date,
      (m: RawManifest) => (m.signoffs.reducedOperations.spareKeeper = "yes"),
      (m: RawManifest) => (m.signoffs.reducedOperations = null),
    ])
      expect(() => syntheticManifest(change)).toThrow("signoffs.reducedOperations");
  });

  test("--check prints the notice", () => {
    const lines: string[] = [];
    expect(run(["--check", EXAMPLE_PATH], (line) => lines.push(line))).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("NOTICE spare keeper: there is none.");
    expect(text).toContain("Accepted by nobody yet, without a date");
  });
});

describe("the template against core's strike code", () => {
  const TICK = 50_000_000n;
  /** Whether MarketFactory._createMarkets skips the RANGE market: no edge left, or _narrowBucket. */
  const skipped = (price8: bigint, edgeBps: number[], band: number): boolean => {
    const e = strikes.compact(strikes.positional(price8, edgeBps, TICK));
    return (
      e.length === 0 ||
      e.some((x, j) => j > 0 && (x - (e[j - 1] as bigint)) * 10_000n < 3n * BigInt(band) * x)
    );
  };
  /** Whether it skips an ABOVE market: a strike rounds to zero, or onto the one before it. */
  const collapses = (price8: bigint, strikeBps: number[]): boolean =>
    strikes.positional(price8, strikeBps, TICK).includes(0n);
  /** Prices from 50 USD, the lowest that the rules cover: close together there, and in uneven steps up to 1,000 USD. */
  const near = Array.from({ length: 400 }, (_, i) => 5_000_000_000n + BigInt(i) * 1_300_007n);
  const prices = [...near];
  for (let p = 5_600_000_000n; p < 100_000_000_000n; p += 7_000_001n + p / 100n) prices.push(p);
  /** The same pseudo-random numbers in every run. */
  const numbers = () => {
    let state = 1;
    return (below: number) => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
  };
  /** Up to `most` rising entries, close together or far apart. */
  const rising = (random: (below: number) => number, most: number): number[] => {
    const scale = [150, 400, 1_200, 9_999][random(4)] as number;
    const list = Array.from({ length: 1 + random(most) }, () => random(2 * scale + 1) - scale);
    return [...new Set(list)].sort((a, b) => a - b);
  };
  const accepted = (edgeBps: number[], band: number): boolean => {
    const m = roomyManifest((raw) => {
      raw.template.edgeBps = edgeBps;
      for (const a of Object.values(raw.assets) as RawManifest[]) a.tieBandBps = band;
    });
    return !manifestProblems(m).some((p) => p.item === "template.edgeBps");
  };
  const strikesAccepted = (strikeBps: number[]): boolean => {
    const m = roomyManifest((raw) => (raw.template.strikeBps = strikeBps));
    return !manifestProblems(m).some((p) => p.item === "template.strikeBps");
  };

  test("no accepted manifest has a strike skipped at any price from 50 USD up", () => {
    const random = numbers();
    const count = { accepted: 0, refusedAndSkipped: 0 };
    for (let i = 0; i < 600; i++) {
      const strikeBps = rising(random, 8);
      const at = prices.find((p) => collapses(p, strikeBps));
      if (strikesAccepted(strikeBps)) {
        count.accepted++;
        expect([strikeBps, at]).toEqual([strikeBps, undefined]);
      } else if (at !== undefined) count.refusedAndSkipped++;
    }
    expect(count.accepted).toBeGreaterThan(100);
    expect(count.refusedAndSkipped).toBeGreaterThan(100);
  });

  test("the strike rule is exact: 1 bp under its bounds, a strike is skipped at 50 USD or just above", () => {
    expect(strikesAccepted([100, 200])).toBe(true);
    expect(strikesAccepted([100, 199])).toBe(false);
    expect(collapses(5_024_920_744n, [100, 199])).toBe(true);
    expect(strikesAccepted([-9_950])).toBe(true);
    expect(collapses(5_000_000_000n, [-9_950])).toBe(false);
    expect(strikesAccepted([-9_951])).toBe(false);
    expect(collapses(5_000_000_000n, [-9_951])).toBe(true);
  });

  test("strikes are not judged while one of them is a placeholder", () => {
    const m = roomyManifest((raw) => (raw.template.strikeBps = [-50, "REPLACE", 25]));
    expect(manifestProblems(m).map((p) => p.item)).toEqual(["template.strikeBps[1]"]);
  });

  test("edges are not judged while one of them is a placeholder", () => {
    const items = (edgeBps: unknown[]) => {
      const m = roomyManifest((raw) => (raw.template.edgeBps = edgeBps));
      return manifestProblems(m).map((p) => p.item);
    };
    expect(items([-9_999, "REPLACE"])).toEqual(["template.edgeBps[1]"]);
    expect(items([-50, "REPLACE", 50])).toEqual(["template.edgeBps[1]"]);
  });

  test("no accepted manifest has its RANGE market skipped at any price from 50 USD up", () => {
    const random = numbers();
    const count = { accepted: 0, refusedAndSkipped: 0 };
    for (let i = 0; i < 600; i++) {
      const band = 25 + random(176);
      const edgeBps = rising(random, 7);
      const at = prices.find((p) => skipped(p, edgeBps, band));
      if (accepted(edgeBps, band)) {
        count.accepted++;
        expect([edgeBps, band, at]).toEqual([edgeBps, band, undefined]);
      } else if (at !== undefined) count.refusedAndSkipped++;
    }
    expect(count.accepted).toBeGreaterThan(100);
    expect(count.refusedAndSkipped).toBeGreaterThan(100);
  });

  test("the rule is close to the factory's: edges 15 bps nearer to zero than the least accepted are skipped at a price", () => {
    const upTo300 = Array.from(
      { length: 19_300 },
      (_, i) => 5_000_000_000n + BigInt(i) * 1_300_007n,
    );
    for (const band of [25, 50, 75, 100, 150, 200]) {
      let width = Math.ceil(1.5 * band); // three tie bands between the edges, before the tick's rounding
      expect(accepted([-width, width], band)).toBe(false);
      while (!accepted([-width, width], band)) width++;
      expect(upTo300.some((p) => skipped(p, [-width, width], band))).toBe(false);
      const nearer = upTo300.some((p) => skipped(p, [15 - width, width - 15], band));
      expect([band, nearer]).toEqual([band, true]);
    }
  });
});

describe("a manifest for the tools", () => {
  test("completeManifest hands a finished manifest on and refuses one with problems, naming them", () => {
    const parsed = roomyManifest(launched);
    const m = completeManifest(parsed, "launch");
    // The types are the point here: tsc refuses a value that may still be a placeholder, and takes a finished one.
    // @ts-expect-error a parsed manifest may still hold a placeholder
    const early: Address = parsed.deployer;
    const deployer: Address = m.deployer;
    const signersOf: Address[] = m.multisigs.owner.owners;
    const tiers: [string, string, string] | null = m.staking.tiers;
    const delay: number = m.timelock.delaySeconds;
    expect([early, deployer, signersOf.length, tiers, delay]).toEqual([
      synthetic(0x11) as Address,
      synthetic(0x11) as Address,
      5,
      LAUNCHED.tiers as [string, string, string],
      172_800,
    ]);
    for (const budgets of ["canary", "launch"] as const)
      expect(() => completeManifest(loadManifest(EXAMPLE_PATH), budgets)).toThrow(
        /deployer: not filled in/,
      );
  });
  test("an opening amount for the launch day only passes for the canary budgets, not for the launch budgets", () => {
    const m = syntheticManifest();
    expect(completeManifest(m, "canary").pool.openingAmount).toBe("5000000000");
    expect(depositorOf(completeManifest(m, "canary"))).toBe(synthetic(0x23) as Address);
    const other = syntheticManifest((raw) => (raw.pool.depositor = synthetic(0x21)));
    expect(depositorOf(completeManifest(other, "canary"))).toBe(synthetic(0x21) as Address);
    expect(() => completeManifest(m, "launch")).toThrow(/needed before the budgets are raised/);
  });
  test("isPlaceholder finds the mark anywhere in a value", () => {
    expect(["REPLACE", "api.REPLACE.example", "replace", 1, null].map(isPlaceholder)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("the schema file and the command", () => {
  test("infra/launch/manifest.schema.json is what the zod schema generates", () => {
    expect(readFileSync(SCHEMA_PATH, "utf8")).toBe(schemaText());
  });

  test("the JSON Schema is closed, and every field says what it is", () => {
    type Node = {
      type?: string;
      description?: string;
      properties?: Record<string, Node>;
      additionalProperties?: Node | boolean;
      anyOf?: Node[];
    };
    const open: string[] = [];
    const unnamed: string[] = [];
    const walk = (n: Node, at: string) => {
      if (n.properties) {
        if (n.additionalProperties !== false) open.push(at);
        for (const [k, v] of Object.entries(n.properties)) {
          if (!v.properties && !v.description) unnamed.push(`${at}.${k}`);
          walk(v, `${at}.${k}`);
        }
      } else if (typeof n.additionalProperties === "object")
        walk(n.additionalProperties, `${at}.*`);
    };
    walk(JSON.parse(schemaText()), "manifest");
    expect(open).toEqual([]);
    expect(unnamed).toEqual([]);
  });

  const call = (...argv: string[]) => {
    const lines: string[] = [];
    const code = run(argv, (l) => lines.push(l));
    return { code, text: lines.join("\n") };
  };

  test("--check lists each problem with its owner and fails; a complete manifest passes", () => {
    const example = call("--check", EXAMPLE_PATH);
    expect(example.code).toBe(1);
    const problems = manifestProblems(loadManifest(EXAMPLE_PATH));
    for (const p of problems)
      expect(example.text).toContain(`${p.owner.padEnd(7)}  ${p.item}: ${p.what}\n`);
    expect(example.text).toContain(`${problems.length} problems`);
    expect(example.text).not.toContain("needed later");
    for (const line of [
      "A pool of 100 USDC takes budgets of up to 2.7 USDC a market with 6 stocks.",
      "The launch day, 6 markets at the canary budgets, can cost the pool 12 USDC at most: 12% of the opening amount.",
      "The launch budgets need a pool of 72 USDC, and a day at them can cost it 12 USDC at most.",
    ])
      expect(example.text.split("\n")).toContain(line);

    const dir = mkdtempSync(join(tmpdir(), "closari-launch-"));
    try {
      const path = join(dir, "manifest.json");
      writeFileSync(path, JSON.stringify(completeJson()));
      const complete = call("--check", path);
      expect(complete.code).toBe(0);
      const limits = [
        "The search for secrets finds common forms, not all of them. It misses a few percent of random keys and every bare key under 20 characters. Read the file before you pass it on.",
        "Strikes, RANGE edges and least budgets were checked for prices of 100 strike steps and above, with their rounding: 50 USD with a step of 0.50, 10 USD with 0.10.",
      ];
      const roomyPool = () => ({ ...completeJson().pool, openingAmount: "7250000000" });
      expect(complete.text).toEndWith(
        `\nthe launch manifest is complete for the launch day\n${limits.join("\n")}`,
      );
      expect(complete.text).toContain("\nneeded later, not for the launch day:\n");
      for (const line of [
        "A pool of 5,000 USDC takes budgets of up to 170 USDC a market with 3 stocks.",
        "The launch day, 9 markets at the canary budgets, can cost the pool 1,260 USDC at most: 25.2% of the opening amount.",
        "The launch budgets need a pool of 7,250 USDC, and a day at them can cost it 2,250 USDC at most.",
      ])
        expect(complete.text.split("\n")).toContain(line);
      writeFileSync(path, JSON.stringify({ ...completeJson(), pool: roomyPool() }));
      expect(call("--check", path).text).toContain("\nthe launch manifest is complete\n");
      const one = completeJson();
      one.timelock.delaySeconds = 1;
      writeFileSync(path, JSON.stringify(one));
      const oneProblem = call("--check", path);
      expect(oneProblem.code).toBe(1);
      expect(oneProblem.text).toMatch(
        /\nteam {5}timelock\.delaySeconds: .*172800.*\nneeded later.*\n.*\n1 problem: 1 for the team, 0 for the tooling$/,
      );
      writeFileSync(path, JSON.stringify({ ...completeJson(), extra: 1 }));
      const bad = call("--check", path);
      expect(bad.code).toBe(1);
      expect(bad.text).toContain("manifest: unknown key extra");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--check prints every amount in whole USDC, CLSR or ETH next to its field", () => {
    const amounts = (v: unknown, at = ""): string[] => {
      if (typeof v === "string") return /^[0-9]+$/.test(v) ? [at] : [];
      if (typeof v !== "object" || v === null) return [];
      const key = (k: string) => (Array.isArray(v) ? `${at}[${k}]` : at ? `${at}.${k}` : k);
      return Object.entries(v).flatMap(([k, x]) => amounts(x, key(k)));
    };
    const raw = completeJson();
    launched(raw);
    raw.pool.openingAmount = "50000000000000000000000";
    raw.bounties.close = "1500000";
    const dir = mkdtempSync(join(tmpdir(), "closari-launch-"));
    try {
      const path = join(dir, "manifest.json");
      writeFileSync(path, JSON.stringify(raw));
      const lines = call("--check", path).text.split("\n");
      const printed = lines.filter((l) => / (USDC|CLSR|ETH)$/.test(l));
      expect(printed.map((l) => l.trim().split(": ")[0]).sort()).toEqual(amounts(raw).sort());
      for (const line of [
        "  staking.tiers[0]: 1,000 CLSR",
        "  bounties.close: 1.5 USDC",
        "  pool.openingAmount: 50,000,000,000,000,000 USDC",
        "  assets.NVDA.budgetAbove: 250 USDC",
        "  canary.budgetRange: 140 USDC",
        "  service.relayer.dailyGasWei: 0.0005 ETH",
        "  service.keeper.fundingWei: 0.003 ETH",
      ])
        expect(printed).toContain(line);
      // The example's placeholders are listed as problems, not as amounts.
      const example = call("--check", EXAMPLE_PATH).text;
      expect(example).toContain("  bounties.close: 0.02 USDC\n");
      expect(example).not.toMatch(/^ {2}service\.keeper\.spareFundingWei/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--check without a path reads the file that LAUNCH_MANIFEST names", () => {
    const before = process.env.LAUNCH_MANIFEST;
    try {
      process.env.LAUNCH_MANIFEST = EXAMPLE_PATH;
      expect(call("--check").text).toContain("deployer: not filled in");
      delete process.env.LAUNCH_MANIFEST;
      expect(call("--check").code).toBe(2);
    } finally {
      if (before === undefined) delete process.env.LAUNCH_MANIFEST;
      else process.env.LAUNCH_MANIFEST = before;
    }
  });

  test("--schema prints the schema; with --write it writes the file", () => {
    expect(call("--schema")).toEqual({ code: 0, text: schemaText().trimEnd() });
    const dir = mkdtempSync(join(tmpdir(), "closari-launch-"));
    try {
      const path = join(dir, "manifest.schema.json");
      expect(run(["--schema", "--write"], () => {}, path)).toBe(0);
      expect(readFileSync(path, "utf8")).toBe(schemaText());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("anything else prints the usage and fails", () => {
    for (const argv of [[], ["--write"], ["--check", "a", "b"], ["--chekc", EXAMPLE_PATH]]) {
      const r = call(...argv);
      expect([argv, r.code]).toEqual([argv, 2]);
      expect(r.text).toContain("launch:manifest --check");
    }
  });

  test("bun run launch:manifest runs it", () => {
    const r = Bun.spawnSync(["bun", "run", "launch:manifest", "--check", EXAMPLE_PATH], {
      cwd: ROOT,
    });
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).toContain("deployer: not filled in");
  });
});
