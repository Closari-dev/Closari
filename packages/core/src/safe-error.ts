// What a chain script or the proof verifier may print or store about an error. A viem error's message and cause
// carry the request URL, and an RPC URL can hold an API key (CI's RPC_8453 secret): use only the short message, or
// the error's name, never the message or the cause, and blank anything that still looks like a URL.

/** A shorter part of a path or query is an ordinary word such as "v2" or "rpc". A key is longer. */
const KEY_MIN = 8;
const PASSWORD_MIN = 4;
/** The host itself, with its port or without: it says where to look, and nothing about anybody. */
const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])(:\d+)?$/i;

function decoded(x: string): string {
  try {
    return decodeURIComponent(x);
  } catch {
    return x;
  }
}
function partsOf(url: string): string[] {
  const long = (x: string[]) => x.filter((p) => p.length >= KEY_MIN);
  if (!URL.canParse(url)) {
    // Without its scheme: hidden, that would keep safeErrorText from seeing a whole URL as one.
    const rest = url.replace(/^[a-z][a-z0-9+.-]*:\/*/i, "");
    return long([...rest.split(/[/?#&=@\s]+/), ...rest.split(/[/?#&=@:\s]+/)]);
  }
  const u = new URL(url);
  // A database's address, role and name are in its ordinary messages. Only the password is a secret.
  if (/^postgres/.test(u.protocol)) return u.password.length >= PASSWORD_MIN ? [u.password] : [];
  const query = u.search.slice(1);
  const parts = [...u.pathname.split("/"), ...query.split(/[&=]/), u.username, u.password];
  return [u.host, u.hostname, ...long([u.pathname, query, ...parts])];
}

/** The longest text kept. A node can answer an error with a whole page, and a webhook refuses a body that long. */
const MAX_TEXT = 300;

export type ErrorTexts = {
  /** From here on no error text shows the host, the path, a key or a login of this URL, in whatever form. A local address
   *  stays readable, wherever in the URL it stands. */
  hideUrl(url: string): void;
  safeErrorText(e: unknown): string;
};

/** What a node can echo of a URL without its scheme ("host/v2/KEY") or escaped ("https:\\/\\/host"): no pattern finds
 *  that, so a service names its own URLs. Each call has a list of its own; a process uses the one below. */
export function errorTexts(): ErrorTexts {
  const hidden = new Set<string>();
  let hiddenPattern: RegExp | null = null;
  return {
    hideUrl(url) {
      for (const part of partsOf(url.trim()))
        for (const form of [part, decoded(part)])
          if (form && !LOCAL.test(form)) hidden.add(form).add(form.replaceAll("/", "\\/"));
      if (hidden.size === 0) return;
      const longest = [...hidden].sort((a, b) => b.length - a.length);
      const literal = longest.map((x) => x.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&"));
      hiddenPattern = new RegExp(literal.join("|"), "gi");
    },
    safeErrorText(e) {
      const short =
        typeof e === "object" &&
        e !== null &&
        "shortMessage" in e &&
        typeof e.shortMessage === "string"
          ? e.shortMessage
          : undefined;
      const text = short ?? (e instanceof Error ? e.name : "unknown error");
      // Our own URLs' parts go before the cut, which could leave the start of a key. Far more is read than is kept.
      const own = hiddenPattern
        ? text.slice(0, 20 * MAX_TEXT).replace(hiddenPattern, "<hidden>")
        : text;
      // Cut before blanking: on a long run of letters the pattern takes time that grows with the square of its length.
      const cut = own.length > MAX_TEXT ? `${own.slice(0, MAX_TEXT)}…` : own;
      return cut.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");
    },
  };
}

/** The process's own list: envReader puts every URL of the settings there. */
export const { hideUrl, safeErrorText } = errorTexts();
