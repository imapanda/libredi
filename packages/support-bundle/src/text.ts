import type { Known } from "./known.ts";

/*
 * The rules for free text: what has the shape of a secret, of an address or of a document, whoever it
 * belongs to. They come after the known values (known.ts), and the last check of a bundle (scan.ts)
 * looks for the same shapes again.
 *
 * Every repetition has a bound, and a line that is too long is not read: what comes here can be made by
 * anyone who sends a request, and must not hold the command for hours.
 */

/** Longer lines are a document or a dump, whatever they say. */
export const LONGEST_LINE = 16 * 1024;

/** What a setting says when it is no secret: `requireAuthentication: none`. */
const CHOICE = "(?:true|false|yes|no|on|off|none|null|dmarc|dkim|required|optional)\\b";
const SECRET_WORD =
  "(?:password|passwd|passphrase|pwd|pass|secret|token|credentials?|cookie|session|signature|auth|authorization|(?:api|access|private|secret|signing)[_-]?key)";

/** Shapes of secrets, each with the name the last check gives it. */
export const SECRET_SHAPES: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: "a part of a key file (PEM)", pattern: /-----(?:BEGIN|END) [A-Z0-9 ]{1,60}-----/g },
  { name: "an age private key", pattern: /AGE-SECRET-KEY-1[0-9A-Z]{10,200}/gi },
  { name: "an api token", pattern: /libredi_[0-9a-f]{16}_[A-Za-z0-9_-]{20,100}/g },
  { name: "a sealed secret", pattern: /\blsec[0-9]\.[A-Za-z0-9_.+/=-]{20,8000}/g },
  {
    name: "a signed token (JWT)",
    pattern: /\beyJ[A-Za-z0-9_-]{8,8000}\.[A-Za-z0-9_-]{8,8000}(?:\.[A-Za-z0-9_-]{1,8000})?/g,
  },
  {
    name: "a token of another service",
    pattern:
      /\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{16,255}|github_pat_\w{20,255}|glpat-[\w-]{16,64}|xox[abeoprs]-[\w-]{8,255}|sk-[\w-]{16,255}|whsec_[\w+/=-]{8,255})/g,
  },
  {
    name: "a header that authenticates",
    pattern:
      /\b(?:(?:proxy-)?authorization|(?:set-)?cookie)["']?\s{0,3}[:=]\s{0,3}(?![\s"']{0,4}\[)[^\s][^\r\n]{0,8000}/gi,
  },
  {
    name: "a credential of a request",
    pattern: /\b(?:Bearer|Basic|Digest)\s{1,3}[A-Za-z0-9._~+/=-]{8,8000}/gi,
  },
  {
    name: "a password in an address",
    pattern: /(?:\b[a-z][a-z0-9+.-]{0,20}:)?\/\/[^\s/@:"'[\]]{0,256}:[^\s@"]{1,512}@/gi,
  },
  {
    name: "a user and a password",
    pattern:
      /(?<![\w/:@.-])[^\s:@/"'()[\]]{1,64}:[^\s:@/"'()[\]]{3,128}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}/g,
  },
  {
    name: "a password beside its name",
    pattern: new RegExp(
      `(?<![a-z0-9])(?:[a-z0-9]{1,30}[_-]){0,6}[a-z0-9]{0,20}${SECRET_WORD}(?:[_-][a-z0-9_-]{1,30}|s)?["']?\\s{0,3}(?:[=:]|(?:is|was)\\s)\\s{0,3}(?!["']?\\[|["']?${CHOICE})(?:"[^"]{1,2000}"|'[^']{1,2000}'|[^\\s,;"'()]{4,2000})`,
      "gi",
    ),
  },
];

/** The start of a document: everything from there to the end of the line is its content. */
const DOCUMENT_START =
  /(?:\bUNA[^\w\s]{5,6}|\bUN[BGHTZ]\+|\b[A-Z]{3}\+[^\s'+]{0,100}[+:'][^']{0,400}'|\bISA\*\d\d\*|\b(?:GS|ST|SE|GE|IEA)\*[A-Z0-9]{1,9}\*|<\?xml)[\s\S]*/;
/** Markup: a closing tag, or a name with a prefix. `<service>`, which our own advice writes, is neither. */
const MARKUP = /<\/[A-Za-z][\w:.-]{0,80}>|<[A-Za-z][\w.-]{0,40}:[A-Za-z]/;

/** Whether a line holds a part of a document. */
export function holdsDocument(line: string): boolean {
  return DOCUMENT_START.test(line) || MARKUP.test(line);
}

/** A long run of letters and digits that no word, name of a file or identifier makes. */
const OPAQUE = /[A-Za-z0-9+/_-]{20,}={0,2}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a run is random rather than written by a person: a key, a token, a digest. */
function random(run: string): boolean {
  if (UUID.test(run)) return false;
  const digits = run.match(/[0-9]/g)?.length ?? 0;
  if (/[a-z]/.test(run) && /[A-Z]/.test(run) && digits >= 3) return true;
  return run.split(/[/_-]/).some((part) => {
    const numbers = part.match(/[0-9]/g)?.length ?? 0;
    if (part.length < 16 || numbers === 0 || numbers === part.length) return false;
    // Letters and digits in turn: a word with a number at its end is not one.
    return (part.match(/[a-z][0-9]|[0-9][a-z]/gi)?.length ?? 0) >= 4;
  });
}

/** The opaque runs of a text, but the digests of images (`sha256:…`), which are public. */
export function opaqueRuns(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(OPAQUE)) {
    const digest = text.slice(Math.max(0, match.index - 7), match.index) === "sha256:";
    if (digest && /^[0-9a-f]{12,64}$/.test(match[0])) continue;
    if (random(match[0])) found.push(match[0]);
  }
  return found;
}

const ADDRESS = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s"'<>\\)\]]{1,4000})/gi;
/** An address with its user and its password, which can hold what ends an address elsewhere. */
const ADDRESS_OF_A_USER =
  /((?:\b[a-z][a-z0-9+.-]{0,20}:)?\/\/)[^\s/@:"'[\]]{0,256}:[^\s@"]{1,512}@([^\s"'<>\\)\]]{1,4000})/gi;
/** What shows nothing, or changes how the rest shows: a name or a secret could hide behind it. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
export function visible(text: string): string {
  return text.replace(UNSEEN, (c) => (c === "\t" ? c : ""));
}
/** Ends that no file of Libredi has, so that `compose.yaml` and `check-stack.sh` stay. */
const DOMAIN =
  "(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.){1,8}(?:com|net|org|eu|fr|de|uk|es|it|be|nl|ch|at|pl|pt|lu|ie|dk|se|fi|no|cz|ro|gr|us|ca|cn|jp|in|br|au|io|co|biz|info|cloud|online|tech|store|shop|group|test|invalid|example|local|lan|internal|corp|intra)";
/** A host without its scheme, with or without a path. */
const HOST = new RegExp(
  `(?<![\\w@./[-])(${DOMAIN})(?![\\w-])(:\\d{1,5})?(/[^\\s"'<>)\\]]{1,4000})?`,
  "gi",
);
export const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,250})\.[A-Za-z]{2,24}/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g;
/** All eight groups, or some of them with `::`: a time of day (20:40:03) is neither. */
const IPV6 =
  /(?<![0-9A-Za-z:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![0-9A-Za-z:])/gi;
/** As long as a GLN, a SIRET, a GTIN, a phone or an account number. */
export const LONG_NUMBER = /(?<![\w.-])\d{8,}(?![\w-])/g;

/** Capitals and digits, in one run or in groups of up to four. */
const CAPITALS =
  /(?<![A-Za-z0-9])[A-Z]{2}(?:[A-Z0-9]{7,34}|\d{2}(?: [A-Z0-9]{1,4}){2,8})(?![A-Za-z0-9])/g;
/** The VAT numbers and bank accounts of a text (`FR40303265045`, an IBAN), which name a company. */
export function companyNumbers(text: string): string[] {
  return (text.match(CAPITALS) ?? []).filter((run) => (run.match(/\d/g)?.length ?? 0) >= 7);
}

/** Hosts that name nobody: the services of the stack, this machine, and where Libredi comes from. */
const PUBLIC_HOSTS =
  /^(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|api|worker|translator|connectors|mcp|web|postgres|proxy|proxy-tls|sftp-gateway|prometheus|alertmanager|node-exporter|(?:[a-z0-9-]+\.)*(?:ghcr\.io|github\.com|docker\.com|docker\.io|letsencrypt\.org|npmjs\.org|postgresql\.org))$/i;
const PUBLIC_REPOSITORIES =
  /^(?:ghcr\.io\/imapanda|(?:www\.)?github\.com\/imapanda\/libredi|(?:[a-z0-9-]+\.)*(?:docker|postgresql|letsencrypt)\.(?:com|org|io))(?![\w.-])/i;

/** Addresses of no one in particular: this machine, private networks, and "every address". */
const LOCAL_IPV4 = /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const LOCAL_IPV6 = /^(?:::1?|fe80:.*|f[cd][0-9a-f]{2}:.*)$/i;

/** The public addresses of a text, IPv4 and IPv6. */
export function publicAddresses(text: string): string[] {
  return [
    ...(text.match(IPV4) ?? []).filter((found) => !LOCAL_IPV4.test(found)),
    ...(text.match(IPV6) ?? []).filter((found) => !LOCAL_IPV6.test(found)),
  ];
}

/** An address after its scheme (`https://`) with its host and its path replaced, unless it is one of Libredi's own. */
function address(known: Known, scheme: string, rest: string): string {
  const trailing = /[.,;:]+$/.exec(rest.slice(-8))?.[0] ?? "";
  const body = rest.slice(0, rest.length - trailing.length);
  const end = body.search(/[/?#]|$/);
  const at = body.lastIndexOf("@", end);
  const authority = body.slice(at + 1, end);
  const user = at < 0 ? "" : "[user]@";
  const [, host = authority, port = ""] = /^(.*?)(:\d+)?$/.exec(authority) ?? [];
  if (user === "" && PUBLIC_REPOSITORIES.test(body)) return `${scheme}${body}${trailing}`;
  // A name that was replaced already ([host-2]) stays.
  const shown = PUBLIC_HOSTS.test(host) || host.startsWith("[") ? host : known.alias("host", host);
  return `${scheme}${user}${shown}${port}${end === body.length ? "" : "/[path]"}${trailing}`;
}

/** A line of free text without its secrets, the names and addresses of people, and any document. */
function scrubLine(known: Known, line: string): string {
  if (line.length > LONGEST_LINE) return `[a line of ${line.length} characters, removed]`;
  let out = known.replace(visible(line));
  out = out.replace(ADDRESS_OF_A_USER, (_, scheme: string, rest: string) =>
    address(known, scheme, `user@${rest}`),
  );
  for (const { pattern } of SECRET_SHAPES) {
    out = out.replace(pattern, (match) => {
      const kept = /^([a-z0-9_-]{1,200}["']?\s{0,3}[=:]\s{0,3})/i.exec(match)?.[1];
      // `password=…` keeps its name; what holds a user keeps nothing of it.
      return kept === undefined || match.endsWith("@") || match.includes("@")
        ? "[secret]"
        : `${kept}[secret]`;
    });
  }
  // The value of a tag is on both sides of it: such a line is content as a whole.
  if (MARKUP.test(out)) return "[document]";
  out = out.replace(DOCUMENT_START, "[document]");
  out = out.replace(ADDRESS, (_, scheme: string, rest: string) => address(known, scheme, rest));
  out = out.replace(EMAIL, (match) => known.alias("email", match));
  out = out.replace(HOST, (match, host: string, port = "", path = "") =>
    PUBLIC_HOSTS.test(host)
      ? match
      : `${known.alias("host", host)}${port}${path === "" ? "" : "/[path]"}`,
  );
  out = out.replace(IPV4, (found) =>
    LOCAL_IPV4.test(found) ? found : known.alias("address", found),
  );
  out = out.replace(IPV6, (found) =>
    LOCAL_IPV6.test(found) ? found : known.alias("address", found),
  );
  for (const run of new Set(opaqueRuns(out))) out = out.replaceAll(run, "[opaque]");
  for (const run of new Set(companyNumbers(out))) out = out.replaceAll(run, "[number]");
  return out.replace(LONG_NUMBER, "[number]");
}

/**
 * Free text without what has to go, line by line. What a key file holds between its first and its
 * last line goes with them.
 */
export function createScrubber(known: Known): (line: string) => string {
  let inKey = false;
  return (line) => {
    const starts = /-----BEGIN [A-Z0-9 ]{1,60}-----/.test(line.slice(0, LONGEST_LINE));
    const ends = /-----END [A-Z0-9 ]{1,60}-----/.test(line.slice(0, LONGEST_LINE));
    const shown = starts || ends || inKey ? "[secret]" : scrubLine(known, line);
    if (starts) inKey = true;
    if (ends) inKey = false;
    return shown;
  };
}

/** A whole text, through {@link createScrubber}. */
export function scrubText(known: Known, text: string): string {
  return text.split("\n").map(createScrubber(known)).join("\n");
}
