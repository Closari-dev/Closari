// Overview §10 "Who can use it", (U) entries included (spec §8.8). The legal review of this list is a team item.
export type BlockEntry = { code: string; reason: string };

const group = (reason: string, codes: string[]): BlockEntry[] =>
  codes.map((code) => ({ code, reason }));

export const BLOCKED_COUNTRIES: readonly BlockEntry[] = [
  ...group("United States and territories", ["US", "PR", "GU", "VI", "AS", "MP", "UM"]),
  ...group("Canada", ["CA"]),
  ...group("United Kingdom, Crown Dependencies and Gibraltar", ["GB", "GG", "JE", "IM", "GI"]),
  // biome-ignore format: one row per group
  ...group("European Union", [
    "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
    "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  ]),
  ...group("European Economic Area", ["IS", "LI", "NO"]),
  ...group("EU outermost regions and Åland", ["GF", "GP", "MQ", "RE", "YT", "MF", "AX"]),
  ...group("Switzerland (U)", ["CH"]),
  ...group("United Arab Emirates (U)", ["AE"]),
  ...group("Restricted market (Overview §10)", ["AU", "SG", "TH", "TW", "BR", "AR", "KR", "UA"]),
  ...group("Comprehensive sanctions programme", ["CU", "IR", "KP", "SY"]),
  // biome-ignore format: one row per group
  ...group("Country sanctions programme (conservative)", [
    "RU", "BY", "VE", "MM", "AF", "IQ", "LB", "LY", "SO", "SS", "SD", "YE", "CF", "CD", "ML",
  ]),
];

/** Listed although UA is blocked, so they stay covered if that entry ever changes. */
export const BLOCKED_REGIONS: readonly BlockEntry[] = group("Occupied territory (sanctions)", [
  "UA-43",
  "UA-40",
  "UA-14",
  "UA-09",
]);

const COUNTRY_SET = new Set(BLOCKED_COUNTRIES.map((c) => c.code));
const REGION_SET = new Set(BLOCKED_REGIONS.map((r) => r.code));

export function isBlockedCountry(code?: string | null): boolean {
  return !!code && COUNTRY_SET.has(code.trim().toUpperCase());
}

export function isBlockedRegion(code?: string | null): boolean {
  return !!code && REGION_SET.has(code.trim().toUpperCase());
}
