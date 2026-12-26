// The launch check without a chain. scripts/test/e2e/setup.test.ts runs its chain part against a node.
import { describe, expect, test } from "bun:test";
import { leftOut, poolCopy, steps } from "@closari/core";
import { getContractAddress } from "viem";
import {
  closedFinding,
  exDaysProblem,
  type Finding,
  leftOutFindings,
  marketsProblem,
  type Offline,
  offlineFindings,
  parseCheck,
  personFindings,
  questionsOf,
  type Report,
  readOffline,
  replayProblem,
  report,
  type SiteFacts,
  secondRpcProblem,
  serviceFindings,
  siteProblem,
} from "./check.ts";
import { apiOf, disclosureProblem } from "./deposit-cap.ts";
import type { CompleteManifest } from "./input.ts";
import { type LaunchManifest, loadManifest, manifestProblems } from "./manifest.ts";
import { type Prediction, predict, type Views } from "./predict.ts";
import {
  EXAMPLE_PATH,
  exampleJson,
  larger,
  type RawManifest,
  stockEntry,
  synthetic,
  syntheticManifest,
} from "./testing.ts";

const HASH = "b2".repeat(32); // the report that the synthetic manifest signs
const MANIFEST_HASH = "c3".repeat(32);
const TREE = "7e".repeat(20);
/** Accounts as real ones look: a made-up one is refused in the prediction. */
const real = (nonce: bigint) => getContractAddress({ from: `0x${"11".repeat(20)}`, nonce });
/** The stocks of the launch: the example has them, and no test names them where any stock would do. */
const LAUNCH = Object.keys(exampleJson().assets);
const LAST = LAUNCH.at(-1) as string;
/** The larger plan, which has every kind of market, with the stocks of the launch and a pool that carries them. */
const manifest = (change: (raw: RawManifest) => void = () => {}) =>
  syntheticManifest((raw) => {
    larger(raw);
    raw.assets = Object.fromEntries(
      LAUNCH.map((t) => [
        t,
        { ...stockEntry(t), budgetAbove: "250000000", budgetRange: "250000000" },
      ]),
    );
    raw.pool.openingAmount = "8000000000";
    raw.deployer = real(1n);
    raw.clsr.stakingDeployer = real(2n);
    change(raw);
  });
const m = manifest() as CompleteManifest;

/** The six rules of a report, by the ids that apps/replay gives them. */
const GATES = [
  "closed-from-a-round",
  "day-voids",
  "above-ties",
  "logic-mismatches",
  "fork-mismatches",
  "pool-loss-above-budget",
];
const replay = (change: (json: Report["json"]) => void = () => {}): Report => {
  const json: Report["json"] = {
    chain: { id: 8453, name: "Base" },
    window: { end: m.signoffs.replay.windowEnd, days: 30 },
    source: { contracts: { tree: TREE } },
    passed: { launch: true },
    sections: [
      {
        profile: "launch",
        // In another order than the manifest: only the set counts.
        stocks: LAUNCH.toReversed(),
        strikeBps: [...m.template.strikeBps],
        edgeBps: [...m.template.edgeBps],
        budget: m.canary.budgetAbove,
        gates: GATES.map((id) => ({ id, name: `The rule ${id}`, status: "pass" })),
        byStock: LAUNCH.map((ticker) => ({ ticker, tokenDays: 30 })),
      },
    ],
    unknownTokenDays: [],
  };
  change(json);
  return { name: "report.json", sha256: HASH, json };
};
const VIEWS = Object.fromEntries(LAUNCH.map((t, i) => [t, synthetic(0xe1 + i)])) as Views;
/** A site that says what this manifest does. */
const siteOf = (of: LaunchManifest): SiteFacts => ({
  launch: {
    budget: Number(of.canary.budgetAbove) / 1e6,
    pool: Number(of.pool.openingAmount) / 1e6,
    tickers: Object.keys(of.assets),
    fullFeeBps: Number(of.fees.baseFeeBps),
    fullFeeWeeks: 2,
  },
  baseFeeBps: Number(of.fees.launchPeriod.baseFeeBps),
});
const world = (change: Partial<Offline> = {}): Offline => ({
  site: siteOf(change.manifest ?? m),
  now: Date.UTC(2026, 11, 28) / 1_000,
  manifestSha256: MANIFEST_HASH,
  ...{ manifest: m, reports: [replay()], contractsTrees: [TREE], licenceText: "" },
  headers: new Map([
    ["src/A.sol", "BUSL-1.1"],
    ["src/vendor/B.sol", "MIT"],
  ]),
  repository: {
    ...{ changed: "", ci: async () => null },
    predictions: [
      {
        ...predict(m.deployer, m.clsr.stakingDeployer),
        ...{ views: VIEWS, manifestSha256: MANIFEST_HASH },
      },
    ],
  },
  ...change,
});
const open = (findings: readonly Finding[]) =>
  findings.filter((f) => f.problem !== null && !f.later);

describe("before the deploy", () => {
  test("a complete manifest on an accepted commit passes, and what is needed later is listed apart", async () => {
    const findings = await offlineFindings(world());
    expect(open(findings)).toEqual([]);
    const { lines, passed } = report(findings);
    expect(passed).toBe(true);
    expect(lines.at(-1)).toBe("nothing speaks against going on");
    expect(lines).toContain("needed later, not for the launch day:");
  });

  test("the launch's own plan passes with a replay of its one market a stock, and needs nothing later", async () => {
    const small = syntheticManifest((raw) => {
      raw.deployer = m.deployer;
      raw.clsr.stakingDeployer = m.clsr.stakingDeployer;
    }) as CompleteManifest;
    const report30 = (template: Partial<Report["json"]["sections"][number]>) =>
      replay((json) => {
        Object.assign(json.sections[0] as object, template);
      });
    const own = { strikeBps: [0], edgeBps: [], budget: "2000000" };
    const { lines, passed } = report(
      await offlineFindings(world({ manifest: small, reports: [report30(own)] })),
    );
    expect(lines.filter((l) => l.startsWith("  "))).toEqual([]);
    expect(passed).toBe(true);
    expect(lines).not.toContain("needed later, not for the launch day:");
    const other = await offlineFindings(world({ manifest: small }));
    expect(open(other).map((f) => f.item)).toEqual(["replay"]);
  });

  test("a prediction without the view of a stock is none", async () => {
    const [own] = world().repository.predictions;
    const { [LAST]: _, ...views } = VIEWS;
    for (const change of [{ views }, { views: undefined }]) {
      const predictions = [{ ...own, ...change }] as Prediction[];
      const repository = { ...world().repository, predictions };
      expect(open(await offlineFindings(world({ repository }))).map((f) => f.item)).toEqual([
        "prediction",
      ]);
    }
  });

  test("the next day to leave out is named with its source, and an open question is never called none", () => {
    const at = (iso: string) => leftOutFindings(["NVDA", "TSLA"], Date.parse(iso) / 1_000);
    const [ahead] = at("2026-12-20T12:00:00Z");
    expect(ahead?.notice).toContain("2026-12-23, dividend payment (https://nvidianews.nvidia.com/");
    expect(ahead?.notice).toContain("--skip-next");
    const [open, none] = at("2026-12-28T12:00:00Z");
    expect(open?.notice).toStartWith("OPEN, dividend payment: ");
    expect(open?.problem).toBeNull();
    expect(none).toEqual({ item: "days to leave out, TSLA", owner: "team", problem: null });
  });

  test("the example is refused with every value that is missing", async () => {
    const example = loadManifest(EXAMPLE_PATH);
    const findings = open(await offlineFindings(world({ manifest: example })));
    const missing = manifestProblems(example).filter((p) => !p.later);
    expect(missing.length).toBeGreaterThan(30);
    expect(findings.map((f) => f.item)).toEqual([
      ...missing.map((p) => p.item),
      ...["replay", "prediction"],
    ]);
    expect(report(findings).passed).toBe(false);
  });

  test("what the team goes without is a notice with the name, and holds nothing back", async () => {
    const findings = await offlineFindings(world());
    const { lines, passed } = report(findings);
    expect(passed).toBe(true);
    const notices = lines.filter((l) => l.startsWith("NOTICE"));
    expect(notices).toEqual([
      expect.stringMatching(/^NOTICE spare keeper: .*Accepted by Example/),
      // Nothing that the team goes without, but something that nobody knows yet.
      ...leftOut
        .openQuestions(Math.floor(world().now / 86_400))
        .map((q) =>
          expect.stringMatching(new RegExp(`^NOTICE days to leave out, ${q.ticker}: OPEN, `)),
        ),
    ]);
    expect(notices.length).toBeGreaterThan(1);
    expect(lines).not.toContain("ok   spare keeper");
    const raw = manifest((m) => {
      delete m.signoffs.reducedOperations;
    });
    const refused = report(await offlineFindings(world({ manifest: raw })));
    expect(refused.passed).toBe(false);
    expect(refused.lines.join()).toContain("service.hotSpare: is null");
  });

  test("each other item is refused on its own", async () => {
    const cases: [string, Partial<Offline>, RegExp][] = [
      [
        "public texts",
        {
          manifest: manifest((raw) => {
            raw.assets[LAST].tieBandBps = 60;
          }),
        },
        new RegExp(`0\\.5%, and ${LAST}`),
      ],
      ["replay", { reports: [] }, /There: none/],
      ["licence", { licenceText: "Licensor: REPLACE" }, /LICENSE/],
      [
        "ex-days",
        { now: Date.UTC(2027, 0, 30) / 1_000 },
        /TSLA was checked only until 2027-01-29(;|$)/,
      ],
      [
        "external review",
        {
          manifest: manifest((raw) => {
            const { by, date } = raw.signoffs.externalReview;
            raw.signoffs.externalReview = { by, date, reportHash: `sha256:${HASH}` };
          }),
        },
        /cannot read a review report/,
      ],
      ["prediction", { repository: { ...world().repository, predictions: [] } }, /launch:predict/],
      [
        "prediction",
        { manifestSha256: HASH },
        /made with another manifest, sha256 (c3){32}, and this one is (b2){32}/,
      ],
      [
        "prediction",
        {
          repository: {
            ...world().repository,
            predictions: [
              ...world().repository.predictions,
              predict(`0x${"11".repeat(20)}`, m.clsr.stakingDeployer),
            ],
          },
        },
        /is of a rehearsal/,
      ],
      ["commit", { repository: { ...world().repository, changed: "?? a.ts" } }, /a\.ts/],
      [
        "commit",
        { repository: { ...world().repository, ci: async () => "CI has not run" } },
        /CI has not run/,
      ],
    ];
    for (const [name, change, reason] of cases) {
      const findings = open(await offlineFindings(world(change)));
      expect(findings.map((f) => f.item)).toEqual([name]);
      expect(findings[0]?.problem).toMatch(reason);
    }
  });

  test("a stock that nobody has checked for ex-days is named, and the last day of a date still counts", () => {
    const other = structuredClone(m) as LaunchManifest;
    (other.assets[LAST] as { token: string }).token = `0x${"12".repeat(20)}`;
    // The first date of all to run out: it counts until its last hour.
    const ends = Object.values(m.assets).map(
      ({ token }) => steps.stepCheckOf(token)?.checkedUntil ?? "",
    );
    const [first] = ends.toSorted() as [string];
    const now = Date.parse(`${first}T23:00:00Z`) / 1_000;
    expect(exDaysProblem(m, now)).toBeNull();
    expect(exDaysProblem(m, now + 3_600)).toContain(`was checked only until ${first}`);
    expect(exDaysProblem(other, now)).toBe(
      `packages/core/src/calendar/steps.ts: ${LAST} has no entry in STEP_CHECKS`,
    );
  });

  test("the replay has to be the signed one, on these contracts, for this launch", () => {
    const says = (change: (json: Report["json"]) => void, of: LaunchManifest = m) =>
      replayProblem(of, [replay(change)], [TREE]);
    const section = (json: Report["json"]) => json.sections[0] as Report["json"]["sections"][0];
    expect(says(() => {})).toBeNull();
    expect(
      says((r) => {
        r.window.end = "2026-12-21";
      }),
    ).toContain("it ends on 2026-12-21");
    expect(
      says((r) => {
        r.window.days = 29;
      }),
    ).toContain("29 days, not 30");
    expect(
      says((r) => {
        r.source.contracts.tree = "00";
      }),
    ).toContain("other contracts");
    expect(
      says((r) => {
        section(r).stocks.pop();
      }),
    ).toContain(
      `it has the stocks ${LAUNCH.toReversed().slice(0, -1).join(", ")}, and the manifest has ${LAUNCH.join(", ")}`,
    );
    expect(
      says((r) => {
        section(r).strikeBps = [-300];
      }),
    ).toContain("other strikes");
    expect(
      says((r) => {
        section(r).edgeBps = [];
      }),
    ).toContain("other range edges");
    expect(
      says((r) => {
        section(r).budget = 1;
      }),
    ).toContain("other budgets");
    expect(
      says((r) => {
        r.unknownTokenDays.push("x");
      }),
    ).toContain("days are missing");
    expect(
      says((r) => {
        section(r).byStock[1] = { ticker: LAUNCH[1] as string, tokenDays: 12 };
      }),
    ).toContain(`${LAUNCH[1]} has 12 days`);
    // One stock more than the manifest is no better than one less.
    const two = structuredClone(m) as LaunchManifest;
    delete two.assets[LAST];
    expect(says(() => {}, two)).toContain(`the manifest has ${LAUNCH.slice(0, -1).join(", ")}`);
    // Another chain has other feeds, whatever else is right.
    expect(
      says((r) => {
        delete r.chain;
      }),
    ).toBe(
      "report.json is a replay of the old chain: it names none, and the launch is on Base (8453)",
    );
    expect(
      says((r) => {
        r.chain = { id: 4663, name: "Robinhood Chain" };
      }),
    ).toContain("a replay of Robinhood Chain (4663)");
    // Each of the six rules has to be there.
    for (const id of GATES)
      expect(
        says((r) => {
          section(r).gates = section(r).gates.filter((g) => g.id !== id);
        }),
      ).toContain(`the gate ${id} was not measured`);
    const failed = { id: "x", name: "Budget gate", status: "fail" };
    expect(
      says((r) => {
        section(r).gates.push(failed);
      }),
    ).toContain('gate "Budget gate" is not');
    const unmeasured = { id: "x", name: "Budget gate", status: "not measured" };
    expect(
      says((r) => {
        section(r).gates.push(unmeasured);
      }),
    ).toContain("is not met");
    expect(
      says((r) => {
        r.passed.launch = false;
      }),
    ).toContain("it did not pass");
    expect(
      says((r) => {
        section(r).profile = "production";
      }),
    ).toContain("no section");
  });

  test("what a longer window gave is told beside a good report, and holds nothing back", async () => {
    const longer = {
      window: { from: "2026-08-10", end: "2026-12-23", days: 95 },
      aboveTies: { name: "ABOVE markets void", status: "fail", value: 0.1756, limit: 0.17 },
    };
    const reports = [replay((r) => Object.assign(r, { longer }))];
    const findings = await offlineFindings(world({ reports }));
    const found = findings.find((f) => f.item === "replay");
    expect(found?.problem).toBeNull();
    expect(found?.notice).toContain(
      '95 trading days, from 2026-08-10 to 2026-12-23, "ABOVE markets void" was 17.6%, above the limit of 17.0%',
    );
    expect(open(findings)).toEqual([]);
  });

  test("the site has to say what the manifest does, the weeks until the full fee too", async () => {
    const site = siteOf(m);
    expect(siteProblem(m, site)).toBeNull();
    const says = (change: Partial<SiteFacts["launch"]>) =>
      siteProblem(m, { ...site, launch: { ...site.launch, ...change } });
    expect(says({ fullFeeWeeks: 3 })).toBe(
      "apps/site/src/markets.js: the days until the full fee is 21 there and 14 in the manifest",
    );
    expect(says({ budget: 3 })).toContain("a market's budget is 3 there and 140 in the manifest");
    expect(says({ tickers: LAUNCH.slice(1) })).toContain("the stocks is ");
    const old = { ...site, launch: { ...site.launch, pool: 1 } };
    expect(open(await offlineFindings(world({ site: old }))).map((f) => f.item)).toEqual([
      "public texts",
    ]);
    // The site of this commit against the launch's own plan.
    const own = readOffline(m).site;
    expect(siteProblem(loadManifest(EXAMPLE_PATH), own)).toBeNull();
  });

  test("reads this repository", () => {
    const { reports, contractsTrees, headers } = readOffline(m);
    // This commit's tree, and the reviewed one, which differs in the licence only.
    expect(contractsTrees).toHaveLength(2);
    expect(headers.size).toBeGreaterThan(20);
    for (const { name, sha256, json } of reports) {
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      // The replay is of the launch template, one market a stock, not of the larger plan that `manifest` gives.
      const signed = syntheticManifest((raw) => {
        raw.signoffs.replay.reportHash = `sha256:${sha256}`;
        const { stocks = [] } = json.sections.find(({ profile }) => profile === "launch") ?? {};
        raw.assets = Object.fromEntries(stocks.map((ticker) => [ticker, stockEntry(ticker)]));
      });
      const problem = replayProblem(signed, reports, contractsTrees);
      if (json.chain?.id !== 8453) expect(problem).toContain("and the launch is on Base (8453)");
      // The committed report of Base is of the contracts of this commit, and has every field that is asked for.
      else
        expect(problem).toBe(
          `${name}: it ends on ${json.window.end}, and the manifest says ${m.signoffs.replay.windowEnd}`,
        );
    }
  }, 60_000);
});

describe("before listing starts", () => {
  const feed = (price: bigint) => ({ readContract: async () => [1n, price, 0n, 0n, 1n] }) as never;

  test("every market has to open at today's prices", async () => {
    expect(await marketsProblem(feed(18_812_000_000n), m)).toBeNull();
    // At 12 USD a strike step of 0.50 puts both edges of the range on one price.
    expect(await marketsProblem(feed(1_200_000_000n), m)).toContain(
      "NVDA at 12 USD does not open every market: lower its tick",
    );
    // A finer step carries a cheaper stock: INTC has 0.10.
    const at = async (price: bigint) => String(await marketsProblem(feed(price), m));
    const under = await at(4_900_000_000n);
    expect(under).toContain("NVDA at 49 USD is under 50 USD, and nothing was checked for that");
    expect(under).not.toContain("INTC");
    expect(await at(990_000_000n)).toContain("INTC at 9.9 USD is under 10 USD");
  });

  test("a market at the price of the listing opens at any price that was checked", async () => {
    const small = syntheticManifest() as CompleteManifest;
    for (const price of [18_812_000_000n, 5_000_000_000n, 5_012_345_678n])
      expect(await marketsProblem(feed(price), small)).toBeNull();
  });

  test("the second provider has the same chain", async () => {
    const primary = {
      getBlockNumber: async () => 5_000n,
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => ({ hash: `0x${blockNumber}` }),
    } as never;
    const second = (hash: string, chainId = 8453) =>
      ({ getChainId: async () => chainId, getBlock: async () => ({ hash }) }) as never;
    expect(await secondRpcProblem(primary, second("0x4000"))).toBeNull();
    expect(await secondRpcProblem(primary, second("0xff"))).toContain("disagree about block 4000");
    expect(await secondRpcProblem(primary, second("0x4000", 1))).toContain("another chain");
  });

  const { relayer, domains } = m.service;
  const caps = {
    ...{ perAccount: relayer.perAccountDay, trades: relayer.dailyMax },
    ...{ gasWei: relayer.dailyGasWei, maxGasPerTrade: String(relayer.maxGas) },
  };
  const good: Record<string, unknown> = {
    [`https://${domains.site}/`]: "<html>",
    [`https://${domains.api}/v1/status`]: { health: "ok", relay: { caps } },
    [`https://${domains.api}/v1/pool`]: {
      ...{ freeCash: "5000000000", funding: { depositor: m.multisigs.treasury.address } },
      disclosure: { version: poolCopy.DISCLOSURE_VERSION },
    },
    [`https://${domains.api}/v1/stats`]: { from: m.launchDate, phase: "launched" },
    [`https://${domains.mcp}/mcp`]: 405,
  };
  const services = async (change: Record<string, unknown> = {}, chainId = 8453) => {
    const answers = { ...good, ...change };
    const findings = await serviceFindings(
      m,
      { freeCash: async () => 5_000_000_000n },
      async (url) => {
        const answer = answers[url];
        if (answer === undefined) throw new Error("connection refused");
        if (typeof answer === "number") return new Response("", { status: answer });
        if (typeof answer === "string")
          return new Response(answer, { headers: { "content-security-policy": "default-src" } });
        return Response.json({ data: answer, meta: { chainId } });
      },
    );
    return Object.fromEntries(open(findings).map((f) => [f.item, f.problem]));
  };

  test("the risks for depositors have to be there, in this commit's words, unless the pool stays closed", async () => {
    const pool = `https://${domains.api}/v1/pool`;
    const with_ = (change: object) =>
      services({ [pool]: { ...(good[pool] as object), ...change } });
    for (const disclosure of [undefined, {}, { version: "2026-01-01" }])
      expect((await with_({ disclosure }))["risks for depositors"]).toContain(
        "does not have the risks",
      );
    const depositor = m.multisigs.treasury.address;
    const says = (body: unknown, status = 200) =>
      disclosureProblem(domains, depositor, async () => Response.json(body, { status }));
    const data = { funding: { depositor }, disclosure: { version: poolCopy.DISCLOSURE_VERSION } };
    expect(await says({ data, meta: { chainId: 8453 } })).toBeNull();
    expect(await says({ data, meta: { chainId: 1 } })).toContain("another chain");
    expect(await says({ data: { ...data, funding: {} }, meta: { chainId: 8453 } })).toContain(
      "other contracts",
    );
    expect(await says({}, 503)).toContain("answers 503");
    expect(await says("no JSON object")).toContain("does not answer as it should");
    expect(apiOf({ site: "x.org", api: "x.org" })).toBe("https://x.org/api/v1");
    expect(apiOf({ site: "x.org", api: "api.x.org" })).toBe("https://api.x.org/v1");
  });

  test("a closed pool holds no market back, and is said", () => {
    expect(closedFinding(0n, 0n).notice).toBe("they are closed, as the manifest says");
    expect(closedFinding(0n, 10_000_000_000n).notice).toContain("--deposit-cap 10000");
    expect(closedFinding(10_000_000_000n, 10_000_000_000n)).toEqual({});
    expect(closedFinding(null, 1n)).toEqual({});
    const { lines, passed } = report([
      { item: "deposits", problem: null, owner: "team", ...closedFinding(0n, 0n) },
    ]);
    expect(passed).toBe(true);
    expect(lines[0]).toBe("NOTICE deposits: they are closed, as the manifest says");
  });

  test("the site, the API and the MCP server serve this launch", async () => {
    expect(await services()).toEqual({});
    const status = `https://${domains.api}/v1/status`;
    const bad = await services({
      [`https://${domains.site}/`]: 502,
      [status]: { health: "indexOld", relay: { caps } },
      [`https://${domains.api}/v1/pool`]: { freeCash: "1", funding: good.funding },
      [`https://${domains.api}/v1/stats`]: { from: "2026-12-01", phase: "pre-launch" },
      [`https://${domains.mcp}/mcp`]: 404,
    });
    expect(Object.keys(bad)).toEqual([
      "site",
      "API",
      "API's contracts",
      "risks for depositors",
      "launch date",
      "MCP server",
    ]);
    expect(bad.API).toBe("its health is indexOld");
    expect(bad["API's contracts"]).toContain("another depositor");
    const limits = { health: "ok", relay: { caps: { ...caps, gasWei: "300000000000000000" } } };
    expect((await services({ [status]: limits })).API).toContain(
      "differ from the manifest: gasWei",
    );
    expect((await services({}, 31_337)).API).toContain("serves chain 31337");
    const cash = { freeCash: "7", funding: { depositor: m.multisigs.treasury.address } };
    expect(
      (await services({ [`https://${domains.api}/v1/pool`]: cash }))["API's contracts"],
    ).toContain("says that the pool has 7");
  });

  test("the launch date is the manifest's, and the services know that it is set", async () => {
    const stats = `https://${domains.api}/v1/stats`;
    for (const wrong of [
      { from: "2026-12-01", phase: "launched" },
      { from: m.launchDate, phase: "pre-launch" },
    ])
      expect((await services({ [stats]: wrong }))["launch date"]).toContain(
        `set LAUNCH_DATE=${m.launchDate}`,
      );
  });

  test("what does not answer is a failure of its item, and the others are checked all the same", async () => {
    const silent = await services({ [`https://${domains.api}/v1/status`]: undefined });
    expect(silent).toEqual({ API: "could not be checked: connection refused" });
  });

  test("a person's word counts only when it is yes", () => {
    const asked: string[] = [];
    const answers = (answer: string | null) =>
      open(
        personFindings(m, (question) => {
          asked.push(question);
          return answer;
        }),
      ).length;
    expect(answers(" Yes ")).toBe(0);
    for (const other of [null, "", "y", "no", "yes?"])
      expect(answers(other)).toBe(questionsOf(m).length);
    expect(asked[0]).toContain("MISSING");
    // Nobody is asked to confirm what the manifest says is missing.
    const names = (hotSpare: string | null, backupTarget: string | null) =>
      questionsOf({ service: { ...m.service, hotSpare, backupTarget } }).map(([name]) => name);
    expect(names(null, "x")).toEqual(["host", "alerts", "outside watch", "wallets"]);
    expect(names("x", "x")).toContain("spare keeper");
    const host = (backupTarget: string | null) =>
      questionsOf({ service: { ...m.service, backupTarget } })[0]?.[2];
    expect(host("x")).toContain("younger than 26 hours");
    expect(host("x")).not.toContain("Last fetch:");
    expect(host("pull: fetched daily by the team's computer")).toContain("Last fetch:");
    expect(host(null)).toEndWith("nothing MISSING but the backup");
  });
});

test("the report and the command line", () => {
  const { lines, passed } = report([
    { item: "a", problem: null, owner: "team" },
    { item: "b", problem: "is missing", owner: "team" },
    { item: "c", problem: "can wait", owner: "tooling", later: true },
  ]);
  expect(passed).toBe(false);
  expect(lines).toContain("ok   a");
  expect(lines).toContain("NOT YET: 1 open");
  expect(lines).toContain("  team     b: is missing");
  expect(lines.at(-1)).toBe("the launch does not go on");
  expect(parseCheck(["--offline"])).toEqual({ live: false, manifest: undefined });
  expect(parseCheck(["--live", "--manifest", "x"])).toEqual({ live: true, manifest: "x" });
  for (const wrong of [[], ["--all"], ["--live", "x"], ["--live", "--manifest"]])
    expect(parseCheck(wrong)).toContain("usage");
});
