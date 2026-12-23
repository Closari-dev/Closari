import { geo as geoList } from "@closari/core";
import { IP_GEOLOCATION } from "../links.js";
import { useLive } from "./context.ts";

type Entry = { code: string; reason: string };

function byReason(entries: readonly Entry[]): [string, string[]][] {
  const groups = new Map<string, string[]>();
  for (const e of entries) {
    const codes = groups.get(e.reason);
    if (codes) codes.push(e.code);
    else groups.set(e.reason, [e.code]);
  }
  return [...groups];
}

const COUNTRIES = byReason(geoList.BLOCKED_COUNTRIES);
const REGIONS = byReason(geoList.BLOCKED_REGIONS);

export default function GeoBanner() {
  const { geo, geoChecked } = useLive();
  if (geo.kind === "open" || !geoChecked) return null;
  const text =
    geo.kind === "blocked"
      ? `New positions are not available from your region${geo.country ? ` (${geo.country})` : ""}. You can still sell, claim, withdraw from the pool and unstake.`
      : "Region check unavailable. New positions are paused until it can be read.";
  return (
    <section className="live-banner live-geo" aria-label="Region">
      <p className="live-flag">Notice · Region</p>
      <p>{text}</p>
      <details>
        <summary>Region list</summary>
        <ul>
          {[...COUNTRIES, ...REGIONS].map(([reason, codes]) => (
            <li key={reason}>
              <strong>{reason}</strong> <span className="live-mono">{codes.join(", ")}</span>
            </li>
          ))}
        </ul>
        <p className="live-geo-note">
          This is a mitigation, not a defence. The contracts can be called directly by anyone.{" "}
          <a href={IP_GEOLOCATION.href} target="_blank" rel="noopener noreferrer">
            {IP_GEOLOCATION.label}
          </a>
        </p>
      </details>
    </section>
  );
}
