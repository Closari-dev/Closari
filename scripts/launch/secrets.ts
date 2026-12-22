// Text that must never stand in a launch manifest: the file is passed around for review and its hash is published.
import { english } from "viem/accounts";

const PHRASE_WORDS: ReadonlySet<string> = new Set(english);
const PHRASE_LENGTH = 12;

/** A piece of a URL that reads as a key: 20 or more letters and digits without a break; as many with - and _, in mixed
 *  case and with a digit; or a UUID. An address is not a key, nor are words joined by dashes, as in a page's address. */
const KEY_PIECE =
  /^(?!0x[0-9a-fA-F]{40}$)(?:[a-zA-Z0-9]{20,}|(?=.*[0-9])(?=.*[a-z])(?=.*[A-Z])[\w-]{20,}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})$/;
const KEY_NAME = /key|token|secret|auth|pass|sig/i;

function urlHoldsKey(url: string): boolean {
  const [, authority = "", path = "", query = ""] =
    /^[^:]+:\/\/([^/?#]*)([^?#]*)(.*)$/.exec(url) ?? [];
  if (authority.includes("@")) return true;
  if (`${path}${query}`.split(/[/:.,;?&=#]/).some((piece) => KEY_PIECE.test(piece))) return true;
  return query.split(/[?&#;]/).some((p) => p.includes("=") && KEY_NAME.test(p.split("=")[0] ?? ""));
}

/** Why `text` looks like a secret, or null. The reason never quotes the text. A hash is written `sha256:<64 hex>`. */
export function secretIn(text: string): string | null {
  const unlabelled = text.replace(/\bsha256:[0-9a-f]{64}(?![0-9a-f])/gi, "");
  if (/[0-9a-f]{64}/i.test(unlabelled) || /-----BEGIN [A-Z ]*PRIVATE KEY/.test(text))
    return 'looks like a private key; a secret stays out of this file (a hash is written "sha256:…")';
  let words = 0;
  for (const word of text.toLowerCase().split(/[\s,]+/)) {
    words = PHRASE_WORDS.has(word) ? words + 1 : 0;
    if (words === PHRASE_LENGTH)
      return "looks like a recovery phrase; a secret stays out of this file";
  }
  for (const [url] of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/\S+/gi))
    if (urlHoldsKey(url))
      return "looks like a URL with credentials; name the environment variable that holds it instead";
  return null;
}
