import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import {
  contentSecurityPolicy,
  inlineScriptHashes,
  nginxHeaders,
  securityHeaders,
} from "./security-headers.mjs";
import { parseConfig } from "./src/live/config.ts";

const CHARSET = '<meta charset="utf-8" />';

function closariHeaders(mode: string, envDir: string): Plugin {
  const cfg = parseConfig(loadEnv(mode, envDir, "VITE_"));
  const live = cfg.mode === "live" ? { apiUrl: cfg.apiUrl, rpcUrl: cfg.rpcUrl } : null;
  let hashes: string[] = [];
  return {
    name: "closari-headers",
    transformIndexHtml(html, ctx) {
      if (ctx.server) return html;
      hashes = inlineScriptHashes(html);
      const meta = contentSecurityPolicy(live, hashes, { meta: true });
      if (!html.includes(CHARSET)) throw new Error("index.html lost its charset meta");
      return html.replace(
        CHARSET,
        `${CHARSET}\n    <meta http-equiv="Content-Security-Policy" content="${meta}" />`,
      );
    },
    writeBundle(options) {
      const dir = options.dir ?? resolve("dist");
      const headers = securityHeaders(live, hashes);
      mkdirSync(dir, { recursive: true });
      writeFileSync(resolve(dir, "security-headers.json"), `${JSON.stringify(headers, null, 2)}\n`);
      writeFileSync(resolve(dir, "security-headers.conf"), `${nginxHeaders(headers)}\n`);
    },
    configurePreviewServer(server) {
      const file = resolve(server.config.build.outDir, "security-headers.json");
      const headers: Record<string, string> = JSON.parse(readFileSync(file, "utf8"));
      server.middlewares.use((_req, res, next) => {
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const envDir = mode === "devnet" ? "./env/devnet" : ".";
  return {
    envDir,
    envPrefix: "VITE_",
    esbuild: { jsx: "automatic" },
    build: { sourcemap: false },
    plugins: [closariHeaders(mode, envDir)],
  };
});
