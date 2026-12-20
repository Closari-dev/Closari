import { type EnvLike, parseConfig, type SiteConfig } from "./config.ts";

export const siteConfig: SiteConfig = parseConfig(import.meta.env as unknown as EnvLike);

if (import.meta.env.DEV && siteConfig.mode === "paper") {
  console.info("Closari paper mode; live config missing or invalid:", siteConfig.missing);
}
