// The HTTP server in a process of its own, for tests that measure it: it prints its port, then its memory in MB twice a second.
import { startHttp } from "../src/main-http.ts";

const { server } = startHttp({ CLOSARI_API_URL: "http://127.0.0.1:9", MCP_PORT: process.argv[2] });
console.log(`port ${server.port}`);
setInterval(() => console.log(`rss ${Math.round(process.memoryUsage.rss() / 1_048_576)}`), 500);
