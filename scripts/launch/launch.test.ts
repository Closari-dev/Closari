import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { calendar, strikes } from "@closari/core";
import { type Address, getAddress } from "viem";
import { CAPS } from "./caps.ts";
import {
  completeManifest,
  isPlaceholder,
  loadManifest,
  MAX_BUDGET,
  MIN_BUDGET,
  manifestProblems,
  manifestSchema,
  type Problem,
  parseManifest,
  run,
  SCHEMA_PATH,
  schemaText,
} from "./manifest.ts";
import { secretIn } from "./secrets.ts";
import {
  completeJson,
  EXAMPLE_PATH,
  exampleJson,
  type RawManifest,
  synthetic,
  syntheticManifest,
} from "./testing.ts";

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
    expect(read).toBe(22);
  });

  test("a template entry lies strictly between -10,000 and 10,000 bps, as in _checkBps", () => {
    expect(source("MarketFactory.sol")).toContain(
      "if (a[i] <= -10_000 || a[i] >= 10_000) revert BadTemplate();",
    );
    expect(source("lib/StrikeMath.sol")).toContain("if (bps <= -10_000) revert BadBps();");
  });

  test("the least budget: b = budget / ln(1 / 2%) reaches B_MIN, and one base unit less does not", () => {
    expect(MIN_BUDGET).toBe(391_202_301n);
    // PriorMath.liquidity in integers: lnWad(50e18) = 3.912023005428146058e18.
    const b = (budget: bigint) => (budget * 10n ** 18n) / (3_912_023_005_428_146_058n + 1n);
    expect(b(MIN_BUDGET) >= CAPS["lib/Constants.sol"].B_MIN).toBe(true);
    expect(b(MIN_BUDGET - 1n) >= CAPS["lib/Constants.sol"].B_MIN).toBe(false);
  });

  test("the largest budget: b = budget / ln 2 stays within B_MAX, and 0.01 USDG more does not", () => {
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
  "RPC_4663",
  "https://explorer.example.org/v2/api?chainid=4663",
  "https://example.org/reports/2027-02-01-closari-external-review-final",
  `https://explorer.example.org/address/${getAddress(`0x${"ab".repeat(20)}`)}`,
  "the seed multisig's own USDG, moved from the treasury in one transfer after the vote",
  LOWER,
  CHECKSUMMED,
  `${LOWER}, ${CHECKSUMMED}`,
  "2027-02-17",
  "2027-02-17T14:30:00Z",
  "2027Q1",
  "100000000000000000000000",
  "RPC_URL_SECONDARY",
  "VITE_WALLETCONNECT_PROJECT_ID",
  "CLOSARI_RPC_4663_ARCHIVE_URL",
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
    ["another chain", (m) => (m.chain.id = 1), "chain.id: must be 4663"],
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
    ["a seed of zero", (m) => (m.pool.seedAmount = "0"), "pool.seedAmount: must be a whole"],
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
    ["an empty text", (m) => (m.pool.seedSource = ""), "pool.seedSource: must be a text"],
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
    for (const name of ["CLOSARI_RPC_4663_ARCHIVE_URL", "WALLETCONNECTPROJECTID"])
      expect(faultsOf((m) => (m.chain.rpcEnv = name))).toBe("");
  });

  test("a variable's name with an underscore is not taken for a key in its field, nor in the file's text", () => {
    for (const name of [
      "WALLETCONNECT_V2PROJECTID",
      "CLOSARI_RPC4663ARCHIVE_URL",
      "RPC_4663_2ND_PROVIDER_1ST_KEY",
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
      ["a text", (m, v) => (m.pool.seedSource = v), "pool.seedSource"],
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
          m.pool.seedSource = v;
          delete m.timelock;
        },
        "pool.seedSource",
      ],
      [
        "a section with an unknown key",
        (m, v) => {
          m.pool.extra = 1;
          m.pool.seedSource = v;
        },
        "pool.seedSource",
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
    const by = '"licence":{"spdx":"MIT","by":"Example signer"';
    const quoting = by.replace("Example signer", () => 'the \\"by\\": field, {date}: \\\\');
    expect(faultsOfText(by, quoting)).toBe("");
  });

  test("a file that holds something else than an object is refused", () => {
    for (const text of ["null", "[]", '"REPLACE"'])
      expect(() => withFile(text, loadManifest)).toThrow("manifest: must be an object");
  });

  test("a byte-order mark, as Windows editors add it, is accepted", () => {
    const text = `\uFEFF${JSON.stringify(completeJson())}`;
    expect(withFile(text, loadManifest).chain.id).toBe(4663);
  });
});

const problemsOf = (change: (raw: RawManifest) => void): Problem[] =>
  manifestProblems(syntheticManifest(change));

/** The paths of every placeholder in a JSON value, walked without the module's own code. */
const placeholders = (v: unknown, at = ""): string[] => {
  if (typeof v === "string") return v.includes("REPLACE") ? [at] : [];
  if (typeof v !== "object" || v === null) return [];
  return Object.entries(v).flatMap(([k, x]) => placeholders(x, at ? `${at}.${k}` : k));
};

describe("the example", () => {
  test("parses, and its problems are exactly its placeholders, all for the team, in section order", () => {
    const example = loadManifest(EXAMPLE_PATH);
    const problems = manifestProblems(example);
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
      "Pool seed amount, source and the seeding multisig": [
        "pool.seedAmount",
        "pool.seedSource",
        "multisigs.seed.address",
      ],
      "Fee split sign-off": ["signoffs.feeSplit.by"],
      Licence: ["signoffs.licence.spdx"],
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
      "External review": ["signoffs.externalReview.reportHash", "signoffs.externalReview.by"],
      "Replay report on the launch window": [
        "signoffs.replay.reportHash",
        "signoffs.replay.windowEnd",
      ],
      "Production domains": ["service.domains.site", "service.domains.api", "service.domains.mcp"],
      "RPC providers": ["service.rpcProviders.primary", "service.rpcProviders.secondary"],
      "Host switch-over and hot spare": ["signoffs.hostSwitchOver.by", "service.hotSpare"],
      "Keeper, spare and relayer ETH; bounty fund": [
        "service.keeper.fundingWei",
        "service.keeper.spareFundingWei",
        "service.relayer.fundingWei",
        "pool.bountyFund",
      ],
      "Alert routes, uptime provider, backup target": [
        "service.alerts.onCall",
        "service.alerts.uptimeProvider",
        "service.backupTarget",
      ],
      "Real-wallet test run": ["signoffs.realWalletTest.by"],
      "Launch date": ["launchDate"],
    };
    for (const [row, wanted] of Object.entries(rows))
      expect([row, wanted.filter((w) => !items.includes(w))]).toEqual([row, []]);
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

/** The zeros of 18 decimals: `1${E18}` is 1 $CLSR. */
const E18 = "0".repeat(18);

describe("rules", () => {
  test("a complete manifest has no problem, with $CLSR launched or not", () => {
    expect(problemsOf(() => {})).toEqual([]);
    expect(problemsOf(launched)).toEqual([]);
  });

  test("a value on its bound is allowed", () => {
    expect(
      problemsOf((m) => {
        m.timelock = {
          launchDelaySeconds: 3_600,
          delaySeconds: 2_592_000,
          finalDelayBy: "2027-03-03",
        };
        Object.assign(m.fees, { baseFeeBps: 200, rampMaxBps: 500 });
        m.fees.launchPeriod = { baseFeeBps: 200, endDate: "2027-03-19" };
        m.bounties = { close: "5000000", batch: "5000000", listing: "5000000" };
        m.pool.limits = { maxBudgetBps: 200, maxReservedBps: 5_000, exitFeeBps: 100 };
        m.template = {
          strikeBps: [-9_950, -300, -200, -100, 0, 100, 200, 9_999],
          edgeBps: [-9_999, -6_000, -3_000, 0, 3_000, 6_000, 9_999],
        };
        Object.assign(m.assets.NVDA, { tieBandBps: 25, volBps: 25 });
        Object.assign(m.assets.TSLA, { tieBandBps: 200, volBps: 2_000 });
        m.canary = { budgetAbove: "391202301", budgetRange: "2000000000" };
        m.multisigs.owner.threshold = 5;
        m.pool.seedAmount = "10000000000000";
        m.signoffs.halt.date = "2027-02-17";
        m.staking.tiers = ["1000000000000000000", "1000000000000000001", "1000000000000000002"];
      }),
    ).toEqual([]);
    expect(problemsOf((m) => (m.fees.launchPeriod.endDate = "2027-02-18"))).toEqual([]);
    expect(problemsOf((m) => (m.timelock.launchDelaySeconds = 172_800))).toEqual([]);
    expect(problemsOf((m) => (m.timelock.finalDelayBy = "2027-02-18"))).toEqual([]);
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
      (m) => (m.multisigs.seed.owners[2] = m.multisigs.seed.owners[0]),
      "multisigs.seed.owners",
      /twice/,
      team,
    ],
    [
      "a signer listed twice in two spellings",
      (m) => m.multisigs.seed.owners.push(LOWER, CHECKSUMMED),
      "multisigs.seed.owners",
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
      "one signature for the pool-seeding multisig",
      (m) => (m.multisigs.seed.threshold = 1),
      "multisigs.seed.threshold",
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
        m.multisigs.seed.owners[0] = LOWER;
      },
      "multisigs.seed.owners",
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
      "the staking deployer as the seed multisig",
      (m) => {
        m.clsr.stakingDeployer = CHECKSUMMED;
        m.multisigs.seed.address = LOWER;
      },
      "multisigs.seed.address",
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
      "a final delay due on the launch day",
      (m) => (m.timelock.finalDelayBy = "2027-02-17"),
      "timelock.finalDelayBy",
      /1 to 14 days after the launch date, 2027-02-17/,
      team,
    ],
    [
      "a final delay due 15 days after the launch",
      (m) => (m.timelock.finalDelayBy = "2027-03-04"),
      "timelock.finalDelayBy",
      /1 to 14 days after the launch date, 2027-02-17/,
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
      "a launch period that ends 31 days after the launch",
      (m) => (m.fees.launchPeriod.endDate = "2027-03-20"),
      "fees.launchPeriod.endDate",
      /30 days/,
      team,
    ],
    [
      "a launch period that ends on the launch date",
      (m) => (m.fees.launchPeriod.endDate = "2027-02-17"),
      "fees.launchPeriod.endDate",
      /after the launch date/,
      team,
    ],
    [
      "a close bounty above 5 USDG",
      (m) => (m.bounties.close = "5000001"),
      "bounties.close",
      /5000000/,
      team,
    ],
    [
      "a batch bounty above 5 USDG",
      (m) => (m.bounties.batch = "5000001"),
      "bounties.batch",
      /5000000/,
      team,
    ],
    [
      "a listing bounty above 5 USDG",
      (m) => (m.bounties.listing = "5000001"),
      "bounties.listing",
      /5000000/,
      team,
    ],
    // pool
    [
      "a market budget above the pool cap",
      (m) => (m.pool.limits.maxBudgetBps = 201),
      "pool.limits.maxBudgetBps",
      /200/,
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
      "a seed above 10,000,000 USDG, as an amount with 18 decimals is",
      (m) => (m.pool.seedAmount = "10000000000001"),
      "pool.seedAmount",
      /10000000000000/,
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
      (m) => (m.assets.MU.tieBandBps = 100),
      "template.edgeBps",
      /-150 and 150 are too close for the tie band of MU:/,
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
      /assets\.4663\.json/,
      tooling,
    ],
    [
      "another token than the pinned one",
      (m) => (m.assets.NVDA.token = synthetic(0x73)),
      "assets.NVDA.token",
      /0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec/i,
      tooling,
    ],
    [
      "another feed than the pinned one",
      (m) => (m.assets.NVDA.clFeed = m.assets.TSLA.clFeed),
      "assets.NVDA.clFeed",
      /0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15/i,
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
      (m) => (m.assets.MU.tieBandBps = 24),
      "assets.MU.tieBandBps",
      /25 .*200/,
      team,
    ],
    [
      "a tie band above 200 bps",
      (m) => (m.assets.MU.tieBandBps = 201),
      "assets.MU.tieBandBps",
      /25 .*200/,
      team,
    ],
    [
      "a volatility under 25 bps",
      (m) => (m.assets.MU.volBps = 24),
      "assets.MU.volBps",
      /25 .*2000/,
      team,
    ],
    [
      "a volatility above 2,000 bps",
      (m) => (m.assets.MU.volBps = 2_001),
      "assets.MU.volBps",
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
    [
      "a canary budget above one asset's budget",
      (m) => (m.assets.AMD.budgetAbove = "399999999"),
      "canary.budgetAbove",
      /AMD/,
      team,
    ],
    [
      "a canary budget of 50 USDG, which opens no market",
      (m) => (m.canary.budgetAbove = "50000000"),
      "canary.budgetAbove",
      /391202301/,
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
      "another halt than the code's",
      (m) => (m.signoffs.halt.secondsBeforeClose = 900),
      "signoffs.halt.secondsBeforeClose",
      /600/,
      tooling,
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

  test("a budget too small for every market is named for the asset and for the canary under it", () => {
    const problems = problemsOf((m) => {
      m.assets.MU.budgetRange = "391202300";
      m.canary.budgetRange = "391202300";
    });
    expect(problems.map((p) => [p.item, p.owner])).toEqual([
      ["assets.MU.budgetRange", team],
      ["canary.budgetRange", team],
    ]);
    for (const p of problems) expect(p.what).toMatch(/391202301/);
  });

  test("a budget above what the factory takes is named, for the canary too", () => {
    const over = "693147180560";
    const items = (change: (m: RawManifest) => void) =>
      problemsOf(change)
        .filter((p) => p.what.includes("693147180559"))
        .map((p) => p.item);
    expect(items((m) => (m.assets.MU.budgetAbove = over))).toEqual(["assets.MU.budgetAbove"]);
    expect(items((m) => (m.assets.MU.budgetRange = over))).toEqual(["assets.MU.budgetRange"]);
    expect(items((m) => (m.canary.budgetAbove = over))).toEqual(["canary.budgetAbove"]);
    expect(items((m) => (m.canary.budgetRange = over))).toEqual(["canary.budgetRange"]);
    expect(items((m) => (m.assets.MU.budgetAbove = "693147180559"))).toEqual([]);
  });

  // HousePool.allocate: a budget × 10,000 ≤ maxBudgetBps × the pool's value, and the day's sum the same way; plus 10%.
  describe("the pool seed", () => {
    const seeded = (seedAmount: string, change: (m: RawManifest) => void = () => {}) =>
      problemsOf((m) => {
        change(m);
        m.pool.seedAmount = seedAmount;
      });

    test("that covers a full day at the launch budgets with 10% to spare is enough, to the base unit", () => {
      // 12 tokens × 7 markets × 2,000 USDG under 40%: 420,000 USDG, and 10%. One market under 0.75%: 266,666.67, and 10%.
      expect(seeded("462000000000")).toEqual([]);
      const problems = seeded("461999999999");
      expect(problems.map((p) => [p.item, p.owner, p.later])).toEqual([
        ["pool.seedAmount", team, true],
      ]);
      expect(problems[0]?.what).toStartWith("needed before the budgets are raised: ");
      expect(problems[0]?.what).toMatch(/ 293333333334 .* 84 markets .* 462000000000 .*10% /);
    });

    test("that covers only the canary budgets holds back the raise, not the launch; one unit less holds back both", () => {
      expect(seeded("92400000000").map((p) => p.later)).toEqual([true]);
      const problems = seeded("92399999999");
      expect(problems.map((p) => [p.item, p.owner, p.later])).toEqual([
        ["pool.seedAmount", team, undefined],
        ["pool.seedAmount", team, true],
      ]);
      expect(problems[0]?.what).toStartWith("needed at launch, for the canary budgets: ");
      const canary = problems[0]?.what;
      expect(canary).toMatch(/canary.* 58666666667 .* 84 markets .* 92400000000 .*10% /);
      expect(canary).toContain("a higher pool.limits.maxBudgetBps, at most 200");
      expect(canary).toContain("fewer launch tokens");
    });

    test("is held to the largest market where a day is small, and a higher limit lowers the amount", () => {
      const one = (m: RawManifest) => {
        m.assets = {
          NVDA: { ...m.assets.NVDA, budgetAbove: "400000000", budgetRange: "800000000" },
        };
        m.canary = { budgetAbove: "400000000", budgetRange: "800000000" };
      };
      expect(seeded("117333333334", one)).toEqual([]);
      expect(seeded("117333333333", one)).toHaveLength(2);
      const strikesLargest = (m: RawManifest) => {
        one(m);
        const budgets = { budgetAbove: "800000000", budgetRange: "400000000" };
        Object.assign(m.assets.NVDA, budgets);
        m.canary = budgets;
      };
      expect(seeded("117333333334", strikesLargest)).toEqual([]);
      expect(seeded("117333333333", strikesLargest)).toHaveLength(2);
      const wider = (m: RawManifest) => {
        one(m);
        m.pool.limits.maxBudgetBps = 200;
      };
      expect(seeded("44000000000", wider)).toEqual([]);
      expect(seeded("43999999999", wider)).toHaveLength(2);
    });

    test("counts only the markets the template opens", () => {
      const noRange = (m: RawManifest) => {
        m.template.edgeBps = [];
        m.canary.budgetRange = "2000000000";
      };
      expect(seeded("396000000000", noRange)).toEqual([]);
      // Six ABOVE markets a token at 400 USDG; the canary RANGE budget is not used.
      expect(seeded("79200000000", noRange).map((p) => p.later)).toEqual([true]);
      const noStrikes = (m: RawManifest) => (m.template.strikeBps = []);
      expect(seeded("293333333334", noStrikes)).toEqual([]);
      expect(seeded("293333333333", noStrikes)).toHaveLength(1);
    });

    test("is not judged while an amount it depends on is a placeholder", () => {
      const changes: ((m: RawManifest) => void)[] = [
        (m) => (m.pool.limits.maxBudgetBps = "REPLACE"),
        (m) => (m.pool.limits.maxReservedBps = "REPLACE"),
        (m) => (m.template.strikeBps = "REPLACE"),
        (m) => (m.template.edgeBps = "REPLACE"),
      ];
      for (const change of changes)
        expect(seeded("1", change).filter((p) => p.item === "pool.seedAmount")).toEqual([]);
      const noCanary = seeded("1", (m) => (m.canary.budgetAbove = "REPLACE"));
      expect(noCanary.filter((p) => p.item === "pool.seedAmount").map((p) => p.later)).toEqual([
        true,
      ]);
      expect(problemsOf((m) => (m.pool.seedAmount = "REPLACE")).map((p) => p.what)).toEqual([
        expect.stringMatching(/^not filled in: /),
      ]);
    });
  });

  /** A launch date with everything that hangs on it moved along, so that only the date is at fault. */
  const launchOn = (date: string, windowEnd: string, quarters: string[]) => (m: RawManifest) => {
    m.launchDate = date;
    for (const signoff of Object.values(m.signoffs) as RawManifest[]) signoff.date = "2026-10-01";
    m.signoffs.replay.windowEnd = windowEnd;
    m.fees.launchPeriod.endDate = calendar.isoOf(calendar.dayIdOf(date) + 14);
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
      m.signoffs.halt.secondsBeforeClose = 1;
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
      ["canary.budgetRange", team],
      ["signoffs.halt.secondsBeforeClose", tooling],
      ["service.domains.api", team],
      ["launchDate", team],
    ]);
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
    const m = syntheticManifest((raw) => {
      raw.template.edgeBps = edgeBps;
      for (const a of Object.values(raw.assets) as RawManifest[]) a.tieBandBps = band;
    });
    return !manifestProblems(m).some((p) => p.item === "template.edgeBps");
  };
  const strikesAccepted = (strikeBps: number[]): boolean => {
    const m = syntheticManifest((raw) => (raw.template.strikeBps = strikeBps));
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
    const m = syntheticManifest((raw) => (raw.template.strikeBps = [-50, "REPLACE", 25]));
    expect(manifestProblems(m).map((p) => p.item)).toEqual(["template.strikeBps[1]"]);
  });

  test("edges are not judged while one of them is a placeholder", () => {
    const items = (edgeBps: unknown[]) => {
      const m = syntheticManifest((raw) => (raw.template.edgeBps = edgeBps));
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
    const parsed = syntheticManifest(launched);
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
  test("a seed that covers only the canary budgets passes for those, and not for the launch budgets", () => {
    const m = syntheticManifest((raw) => (raw.pool.seedAmount = "92400000000"));
    expect(completeManifest(m, "canary").pool.seedAmount).toBe("92400000000");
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

    const dir = mkdtempSync(join(tmpdir(), "closari-launch-"));
    try {
      const path = join(dir, "manifest.json");
      writeFileSync(path, JSON.stringify(completeJson()));
      const complete = call("--check", path);
      expect(complete.code).toBe(0);
      const limits = [
        "The search for secrets finds common forms, not all of them. It misses a few percent of random keys and every bare key under 20 characters. Read the file before you pass it on.",
        "Strikes and RANGE edges were checked for prices of 50 USD and above.",
      ];
      expect(complete.text).toEndWith(`\nthe launch manifest is complete\n${limits.join("\n")}`);
      const one = completeJson();
      one.timelock.delaySeconds = 1;
      writeFileSync(path, JSON.stringify(one));
      const oneProblem = call("--check", path);
      expect(oneProblem.code).toBe(1);
      expect(oneProblem.text).toMatch(
        /\nteam {5}timelock\.delaySeconds: .*172800.*\n1 problem: 1 for the team, 0 for the tooling$/,
      );
      writeFileSync(path, JSON.stringify({ ...completeJson(), extra: 1 }));
      const bad = call("--check", path);
      expect(bad.code).toBe(1);
      expect(bad.text).toContain("manifest: unknown key extra");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--check prints every amount in whole USDG, CLSR or ETH next to its field", () => {
    const amounts = (v: unknown, at = ""): string[] => {
      if (typeof v === "string") return /^[0-9]+$/.test(v) ? [at] : [];
      if (typeof v !== "object" || v === null) return [];
      const key = (k: string) => (Array.isArray(v) ? `${at}[${k}]` : at ? `${at}.${k}` : k);
      return Object.entries(v).flatMap(([k, x]) => amounts(x, key(k)));
    };
    const raw = completeJson();
    launched(raw);
    raw.pool.seedAmount = "50000000000000000000000";
    raw.bounties.close = "1500000";
    const dir = mkdtempSync(join(tmpdir(), "closari-launch-"));
    try {
      const path = join(dir, "manifest.json");
      writeFileSync(path, JSON.stringify(raw));
      const lines = call("--check", path).text.split("\n");
      const printed = lines.filter((l) => / (USDG|CLSR|ETH)$/.test(l));
      expect(printed.map((l) => l.trim().split(": ")[0]).sort()).toEqual(amounts(raw).sort());
      for (const line of [
        "  staking.tiers[0]: 1,000 CLSR",
        "  bounties.close: 1.5 USDG",
        "  pool.seedAmount: 50,000,000,000,000,000 USDG",
        "  assets.NVDA.budgetAbove: 2,000 USDG",
        "  canary.budgetRange: 400 USDG",
        "  service.relayer.dailyGasWei: 0.3 ETH",
        "  service.keeper.fundingWei: 0.5 ETH",
      ])
        expect(printed).toContain(line);
      // The example's placeholders are listed as problems, not as amounts.
      const example = call("--check", EXAMPLE_PATH).text;
      expect(example).toContain("  bounties.close: 2 USDG\n");
      expect(example).not.toMatch(/^ {2}pool\.seedAmount/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--check without a path reads the file that LAUNCH_MANIFEST names", () => {
    const before = process.env.LAUNCH_MANIFEST;
    try {
      process.env.LAUNCH_MANIFEST = EXAMPLE_PATH;
      expect(call("--check").text).toContain("launchDate: not filled in");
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
    expect(r.stdout.toString()).toContain("launchDate: not filled in");
  });
});
