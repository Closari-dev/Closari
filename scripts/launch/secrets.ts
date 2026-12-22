// Text that must never stand in a launch manifest: the file is passed around for review and its hash is published.
import { english } from "viem/accounts";

const PHRASE_WORDS: ReadonlySet<string> = new Set(english);
const PHRASE_LENGTH = 12;

/** Long runs of hex that may stand in the file: a hash with its label, and an address. */
const LABELLED_HASH = /\bsha256:[0-9a-f]{64}(?![0-9a-f])/gi;
const ADDRESS = /(?<![0-9a-z])0x[0-9a-f]{40}(?![0-9a-z])/gi;

/** `name:password@host`, with or without a scheme before it. */
const CREDENTIALS = /[^\s/"'@:]+:(?!\/\/)[^\s"'@]+@[a-z0-9[]/i;
/** The scheme of a copy target without a password, `sftp:user@host:/path`, which reads like `name:password@host`. */
const COPY_SCHEME = /(?<![\w.-])(?:sftp|scp|ssh|rsync):(?=[\w.-]+@[\w.-]+:\/)/gi;
/** A URL, or a host name with a path. Group 1 is the host, 2 the path, 3 what follows it. */
const URL_LIKE =
  /(?:[a-z][a-z0-9+.-]*:\/\/|(?<![\w.-])(?=[\w-]+(?:\.[\w-]+)+(?::\d+)?[/?#]))([^\s"'<>/?#]*)([^\s"'<>?#]*)([^\s"'<>]*)/gi;
const KEY_NAME = /key|token|secret|auth|pass|sig/i;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const LETTER_AND_DIGIT = /^(?=.*[0-9])(?=.*[a-z])/i;
/** Names put digits last (fsn1, GeoLite2); a random text soon has a letter after a digit. */
const LETTER_AFTER_DIGIT = /[0-9][a-z]/i;

/** From a small letter, a capital or a digit straight to another of the three. */
const SWITCH = /(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z])(?=[a-z0-9])|(?<=[0-9])(?=[a-zA-Z])/g;
/** Whether a run, base64 included, switches more often than any name: at almost every second character. */
const isRandom = (run: string): boolean =>
  run.length >= 20 && (run.match(SWITCH)?.length ?? 0) >= 0.45 * run.length;

/** The pieces between anything but letters, digits, - and _. */
const pieces = (text: string): string[] => text.split(/[^\w-]+/);

/** Whether a piece reads as a key wherever it stands: 20 or more characters, unlike a name or words joined by dashes. */
function isKey(piece: string): boolean {
  if (UUID.test(piece)) return true;
  if (piece.length < 20) return false;
  const runs = piece.split(/[-_]+/);
  if (runs.some((run) => run.length >= 20 && LETTER_AND_DIGIT.test(run))) return true;
  const random = runs.filter((run) => LETTER_AFTER_DIGIT.test(run));
  return random.length >= 2 || random.some((run) => run.length >= 8);
}

/** A variable's name: capitals, digits and an underscore. A long part of letters and digits is a key all the same. */
const isVariableName = (text: string): boolean =>
  /^[A-Z][A-Z0-9]*_[A-Z0-9_]*$/.test(text) &&
  !text.split("_").some((run) => run.length >= 20 && LETTER_AND_DIGIT.test(run));
/** A field that names a variable, as it stands in a manifest file. */
const VARIABLE_FIELD = /"\w*Env"\s*:\s*"(\w+)"/g;

/** In a URL a key may be shorter, and in its path it may have no digit. */
const isKeyInHost = (piece: string): boolean =>
  piece.split(/[-_]+/).some((run) => run.length >= 16 && LETTER_AND_DIGIT.test(run));
const isKeyInPath = (piece: string): boolean =>
  isKeyInHost(piece) ||
  /^[a-zA-Z0-9]{20,}$/.test(piece) ||
  /^(?=.*[0-9])(?=.*[a-z])(?=.*[A-Z]).{20,}$/.test(piece);

function urlHoldsKey([, host = "", path = "", rest = ""]: RegExpMatchArray): boolean {
  if (host.includes("@")) return true;
  if (pieces(host).some(isKeyInHost) || pieces(path + rest).some(isKeyInPath)) return true;
  return rest.split(/[?&#;]/).some((p) => p.includes("=") && KEY_NAME.test(p.split("=")[0] ?? ""));
}

/**
 * Why `text` looks like a secret, or null. The reason never quotes the text. It may be the value of `field`, or a whole
 * manifest file. The search finds common forms, not all: it misses a few percent of random keys and every bare key under
 * 20 characters, and it refuses some harmless text. A hash is written `sha256:<64 hex>`.
 */
export function secretIn(text: string, field = ""): string | null {
  const namesVariable = field.endsWith("Env");
  const unlabelled = text.replace(LABELLED_HASH, " ");
  if (/[0-9a-f]{64}/i.test(unlabelled) || /-----BEGIN [A-Z ]*PRIVATE KEY/.test(text))
    return 'looks like a private key; a secret stays out of this file (a hash is written "sha256:…")';
  let words = 0;
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    words = PHRASE_WORDS.has(word) ? words + 1 : 0;
    if (words === PHRASE_LENGTH)
      return "looks like a recovery phrase; a secret stays out of this file";
  }
  if (namesVariable && isVariableName(text)) return null;
  const rest = unlabelled
    .replace(ADDRESS, " ")
    .replace(COPY_SCHEME, " ")
    .replace(VARIABLE_FIELD, (all, name: string) => (isVariableName(name) ? " " : all));
  const advice =
    namesVariable || field === "explorerUrl"
      ? "name the environment variable that holds it instead"
      : "leave it out, or reword it if it is none";
  if (CREDENTIALS.test(rest) || [...rest.matchAll(URL_LIKE)].some(urlHoldsKey))
    return `looks like a URL with credentials; ${advice}`;
  if (pieces(rest).some(isKey) || rest.split(/[^\w+/-]+/).some(isRandom))
    return `looks like a key; ${advice}`;
  return null;
}
