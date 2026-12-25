// The live site's pages on privacy and risks, against the code and the setup that they speak of. When one of these fails,
// the page has to be written again, not the test.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { geo, poolCopy } from "@closari/core";
import { getTableColumns, getTableName } from "drizzle-orm";
import * as api from "../../../../packages/db/src/schema/api.ts";
import { KEY_PATTERN, LINK_DAYS, UNUSED_DAYS } from "../../../api/src/keys.ts";
import { SLIPPAGE_KEY } from "../../src/live/desk.ts";
import { STORAGE_KEY } from "../../src/live/wallet/session.ts";
import {
  BLOCKED_PLACES,
  paperPrivacy,
  paperTerms,
  privacy,
  terms,
} from "../../src/privacy-terms.js";

const ROOT = join(import.meta.dir, "../../../..");
const file = (path: string) => readFileSync(join(ROOT, path), "utf8");
const all = (p: { intro: string; sections: string[][] }) =>
  [p.intro, ...p.sections.flat()].join("\n");
const section = (p: { sections: string[][] }, title: string) =>
  p.sections.find(([t]) => t === title)?.[1] ?? "";
const page = privacy("mainnet", ["https://node.invalid"]);
const risks = terms("mainnet");

describe("privacy", () => {
  test("the API's own tables are the four things that the page names, with no column for an IP address or a country", () => {
    const tables = Object.values(api).map((t) => [
      getTableName(t),
      Object.values(getTableColumns(t)).map((c) => c.name),
    ]);
    expect(Object.fromEntries(tables)).toEqual({
      api_keys: ["key_hash", "key_prefix", "created_at", "last_used_day"],
      api_key_links: ["key_hash", "account", "signature", "issued_at", "expires_at", "created_at"],
      trade_intents: [
        ...["intent_id", "owner", "market", "mode", "intent", "typed_data", "expires_at"],
        "created_at",
      ],
      relays: [
        ...["id", "intent_id", "account", "market", "mode", "utc_day", "tx", "status", "gas_used"],
        ...["fee_wei", "error_code", "created_at"],
      ],
    });
    const chain = file("packages/db/src/schema/chain.ts");
    expect(chain).not.toMatch(/"(ip|ip_address|country|region|user_agent)"/);
  });

  test("how long each is kept", () => {
    const kept = section(page, "What the API keeps");
    expect(file("apps/api/src/deps.ts")).toContain(
      "delete from trade_intents where expires_at < now() - interval '1 hour'",
    );
    expect(kept).toContain("deleted about an hour after the order’s deadline");
    expect(kept).toContain(`deleted after ${UNUSED_DAYS} days without use`);
    expect(kept).toContain(`valid for ${LINK_DAYS} days and is deleted with the key`);
    expect(kept).toContain("first eight characters");
    expect(file("apps/api/src/keys.ts")).toContain("const prefix = key.slice(0, 8);");
    expect(KEY_PATTERN.source).toContain("cls_");
    // Nothing deletes a relayed order.
    expect(kept).toContain("These entries are not deleted.");
    for (const f of ["apps/api/src/trade/relay.ts", "apps/api/src/deps.ts", "apps/api/src/keys.ts"])
      expect(file(f)).not.toMatch(/delete from relays/);
  });

  test("the country comes from the web server's own list, and is asked of nobody", () => {
    const nginx = file("infra/shared-host/production/nginx-locations.conf");
    expect(nginx).toContain("proxy_set_header X-Closari-Country $closari_country;");
    expect(nginx).toContain('proxy_set_header X-Closari-Region "";');
    // Every call that goes on to the API or the MCP server stays out of the access log: its path can hold a wallet's address.
    // How long the log of the site's pages is kept is set on the host (logrotate, 14 days on 2026-12-25).
    const passing = nginx.split(/^location /m).filter((block) => block.includes("proxy_pass "));
    expect(passing).toHaveLength(3);
    for (const block of passing) expect(block).toMatch(/^ {4}access_log off;$/m);
    expect(section(page, "Your IP address and your country")).toContain(
      "Requests to the API are left out of it",
    );
  });

  test("the backups: what, how many, encrypted, and copies that nothing deletes", () => {
    const text = section(page, "Backups");
    const sh = file("infra/backup/backup.sh");
    expect(sh).toContain(
      "-t public.api_keys -t public.api_key_links -t public.trade_intents -t public.relays",
    );
    expect(file("infra/backup/backup.env.example")).toContain(
      "the newest 14 nightly and 8 weekly ones stay",
    );
    expect(text).toContain("newest 14 nightly and 8 weekly");
    expect(sh).toContain(
      "The dump is never on a disk unencrypted. The private key is not on this host",
    );
    expect(file("infra/backup/fetch.ps1")).toContain("deletes nothing, neither there nor here");
    expect(text).toContain("nothing deletes them by itself");
  });

  test("the browser holds what the page names, and nothing else; no cookie, no script of others", () => {
    const text = section(page, "What stays in your browser");
    expect([STORAGE_KEY, SLIPPAGE_KEY]).toEqual(["closari.wallet.rdns", "closari.slippage.bps"]);
    const glob = new Bun.Glob("apps/site/src/**/*.{js,jsx,ts,tsx}");
    const users: string[] = [];
    for (const f of glob.scanSync(ROOT)) {
      const source = file(f);
      expect([f, source]).toEqual([
        f,
        expect.not.stringMatching(/document\.cookie|sessionStorage|indexedDB/),
      ]);
      if (source.includes("localStorage"))
        users.push(f.replaceAll("\\", "/").replace("apps/site/src/", ""));
    }
    // The paper terminal and its fills; the ticket's price limit; light or dark; the wallet.
    expect(users.sort()).toEqual([
      "Terminal.jsx",
      "app/LiveTicket.tsx",
      "appearance.jsx",
      "live/wallet/session.ts",
      "markets.js",
    ]);
    for (const part of ["which kind of wallet", "price limit", "light or dark", "paper terminal"])
      expect(text).toContain(part);
    expect(file("apps/site/security-headers.mjs")).toContain(`"font-src 'self'"`);
    expect(all(page)).toContain("sets no cookies and loads no analytics");
  });
});

describe("terms and risks", () => {
  test("name every blocked country of the API's list, and no other place", () => {
    const names = new Intl.DisplayNames(["en"], { type: "region" });
    /** Groups that the sentence names as one. */
    const groups: Record<string, string> = {
      "United States and territories": "the United States and its territories",
      "United Kingdom, Crown Dependencies and Gibraltar":
        "the United Kingdom with Gibraltar and the Crown Dependencies",
      "European Union": "the EU and the EEA",
      "European Economic Area": "the EU and the EEA",
      "EU outermost regions and Åland": "with their outermost regions",
    };
    const other: Record<string, string> = {
      MM: "Myanmar",
      CD: "the Democratic Republic of the Congo",
      CF: "the Central African Republic",
    };
    let rest = BLOCKED_PLACES;
    for (const { code, reason } of geo.BLOCKED_COUNTRIES) {
      const said = groups[reason] ?? other[code] ?? (names.of(code) as string);
      expect([code, BLOCKED_PLACES]).toEqual([code, expect.stringContaining(said)]);
      rest = rest.replace(said, "");
    }
    // What is left of the sentence are its joining words.
    expect(rest.replace(/\b(and|from countries under sanctions|with|the)\b|[,:\s]/g, "")).toBe("");
  });

  test("say the same as the pool page", () => {
    const text = all(risks);
    for (const t of [
      poolCopy.CONTRACT_REVIEW,
      poolCopy.LOSE_ALL,
      poolCopy.SIMULATION,
      poolCopy.CLOSING,
      poolCopy.GUARDIAN_VOID,
      poolCopy.changesText({ delaySeconds: 3_600, exitFeeCapBps: 100, reservedCapBps: 5_000 }),
    ])
      expect(text).toContain(t);
    expect(text).toContain("There has been no legal review of Closari.");
    expect(text).toContain("They are closed as well when the country cannot be determined.");
    expect(file("infra/shared-host/production/production.env.example")).toMatch(
      /^GEOFENCE_MODE=strict$/m,
    );
  });

  test("no claim about a law, no promise, no name and no address; the live pages are no preview", () => {
    for (const text of [all(page), all(privacy("testnet")), all(risks)]) {
      expect(text).not.toMatch(
        /GDPR|complian|comply|we never|we will|guarantee|secure|safe\b|@|https?:|Ltd|Inc\b|GmbH/i,
      );
      expect(text).not.toMatch(/preview/i);
    }
    expect([page.title, risks.title]).toEqual(["Privacy", "Terms & risks"]);
    expect([paperPrivacy.title, paperTerms.title]).toEqual(["Preview privacy", "Preview terms"]);
    expect(existsSync(join(ROOT, "apps/site/src/Recovery.jsx"))).toBe(true);
  });
});
