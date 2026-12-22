// The API believes X-Real-IP only from the addresses in its TRUSTED_PROXY_CIDRS. On a shared host that must not be all
// of loopback, so the MCP server calls it from a loopback address of its own. fetch cannot choose one; node:http can.
import http from "node:http";
import https from "node:https";

/** `fetch` from the local address `localAddress`, for what ApiClient needs: a text body, a signal, no redirects. The
 *  answer is read whole, so the signal bounds the body too. */
export function fetchFrom(localAddress: string): typeof fetch {
  const f = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const { request } = url.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const req = request(
        url,
        {
          method: init.method ?? "GET",
          headers: Object.fromEntries(new Headers(init.headers)),
          localAddress,
          signal: init.signal ?? undefined,
        },
        (res) => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.resume();
            reject(new Error("unexpected redirect"));
            return;
          }
          const parts: Buffer[] = [];
          res.on("data", (part: Buffer) => parts.push(part));
          res.on("error", reject);
          res.on("end", () => {
            const headers = new Headers();
            for (const [k, v] of Object.entries(res.headers))
              if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
            resolve(new Response(Buffer.concat(parts), { status, headers }));
          });
        },
      );
      req.on("error", reject);
      req.end(typeof init.body === "string" ? init.body : undefined);
    });
  };
  return f as typeof fetch;
}
