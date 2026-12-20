import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.CLOSARI_PREVIEW_ROOT
  ? resolve(process.env.CLOSARI_PREVIEW_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), "dist");
const port = Number(process.argv[2] || 4173);
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
await stat(resolve(root, "index.html"));
// The full header set comes from the build (security-headers.json), written by the Vite plugin.
const securityHeaders = JSON.parse(
  await readFile(resolve(root, "security-headers.json"), "utf8"),
);
const server = http.createServer(async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...securityHeaders, Allow: "GET, HEAD" });
    res.end();
    return;
  }
  try {
    const urlPath = decodeURIComponent(
      new URL(req.url, "http://localhost").pathname,
    );
    let file = resolve(root, "." + urlPath);
    if (file !== root && !file.startsWith(root + sep)) {
      res.writeHead(403, securityHeaders);
      res.end();
      return;
    }
    if (!extname(file)) file = resolve(root, "index.html");
    const bytes = await readFile(file);
    res.writeHead(200, {
      "Content-Type": mime[extname(file)] || "application/octet-stream",
      ...securityHeaders,
      "Content-Length": bytes.length,
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  } catch {
    res.writeHead(404, securityHeaders);
    res.end("File unavailable");
  }
});
server.listen(port, "127.0.0.1", () =>
  console.log("Closari preview: http://127.0.0.1:" + server.address().port + "/"),
);
server.on("error", (err) => {
  console.error(err.message);
  process.exitCode = 1;
});
