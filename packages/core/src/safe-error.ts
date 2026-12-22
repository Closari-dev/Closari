// What a chain script or the proof verifier may print or store about an error. A viem error's message and cause
// carry the request URL, and an RPC URL can hold an API key (CI's RPC_4663 secret): use only the short message, or
// the error's name, never the message or the cause, and blank anything that still looks like a URL.

/** The longest text kept. A node can answer an error with a whole page, and a webhook refuses a body that long. */
const MAX_TEXT = 300;

export function safeErrorText(e: unknown): string {
  const short =
    typeof e === "object" && e !== null && "shortMessage" in e && typeof e.shortMessage === "string"
      ? e.shortMessage
      : undefined;
  const text = short ?? (e instanceof Error ? e.name : "unknown error");
  // Cut before blanking: on a long run of letters the pattern takes time that grows with the square of its length.
  const cut = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
  return cut.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");
}
