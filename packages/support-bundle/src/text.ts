import type { Known } from "./known.ts";

/*
 * The rules for free text: what has the shape of a secret, of an address or of a document, whoever it
 * belongs to. They come after the known values (known.ts), and the last check of a bundle (scan.ts)
 * looks for the same shapes again.
 */

/** Shapes of secrets that the product handles, each with the name the last check gives it. */
export const SECRET_SHAPES: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  {
    name: "a private key (PEM)",
    pattern:
      /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE)[A-Z0-9 ]*-----[\s\S]*?(?:-----END [A-Z0-9 ]*-----|$)/g,
  },
  { name: "an age private key", pattern: /AGE-SECRET-KEY-1[0-9A-Z]{10,}/gi },
  { name: "an api token", pattern: /libredi_[0-9a-f]{16}_[A-Za-z0-9_-]{20,}/g },
  { name: "a sealed secret", pattern: /\blsec[0-9]\.[A-Za-z0-9_.+/=-]{20,}/g },
  {
    name: "a signed token (JWT)",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.?[A-Za-z0-9_-]*/g,
  },
  {
    name: "a credential of a request",
    pattern: /\b(?:Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  },
  {
    name: "a password in an address",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:"'[\]]*:[^\s@"']+@/gi,
  },
  {
    name: "a password beside its name",
    pattern:
      /\b(?:[a-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key))["']?\s*[=:]\s*(?!["']?\[)(?:"[^"]+"|'[^']+'|[^\s,;"'()]{4,})/gi,
  },
];

/** The start of a document: everything from there on is its content. */
export const DOCUMENT_SHAPES =
  /(?:\bUNA[^\w\s]{5,6}|\bUN[BGH]\+|\b[A-Z]{3}\+[^\s'+]*\+[^']*'|\bISA\*\d\d\*|<\?xml|<(?:\w+:)?(?:Invoice|CreditNote|CrossIndustryInvoice)\b)[\s\S]*/;

/** A long run of letters and digits that no word, name of a file or identifier makes. */
const OPAQUE = /[A-Za-z0-9+/_-]{20,}={0,2}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a run is random rather than written by a person: a key, a token, a digest. */
function random(run: string): boolean {
  if (UUID.test(run)) return false;
  if (/^[0-9a-f]{24,}$/i.test(run)) return true;
  return (
    run
      .split(/[/_-]/)
      .some(
        (part) =>
          part.length >= 16 && /[a-z]/.test(part) && /[A-Z]/.test(part) && /[0-9]/.test(part),
      ) ||
    (/[a-z]/.test(run) && /[A-Z]/.test(run) && (run.match(/[0-9]/g)?.length ?? 0) >= 3)
  );
}

/** The opaque runs of a text, but the digests of images (`sha256:…`), which are public. */
export function opaqueRuns(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(OPAQUE)) {
    if (text.slice(0, match.index).endsWith("sha256:") && /^[0-9a-f]{12,64}$/.test(match[0]))
      continue;
    if (random(match[0])) found.push(match[0]);
  }
  return found;
}

const ADDRESS = /\b([a-z][a-z0-9+.-]*):\/\/([^\s"'<>\\)\]]+)/gi;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
/** All eight groups, or some of them with `::`: a time of day (20:40:03) is neither. */
const IPV6 =
  /(?<![0-9A-Za-z:.])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![0-9A-Za-z:])/gi;
/** As long as a GLN, a SIRET, a GTIN, a phone or an account number. */
const LONG_NUMBER = /(?<![\w.-])\d{8,}(?![\w-])/g;

/** Hosts that name nobody: the services of the stack, this machine, and where Libredi comes from. */
const PUBLIC_HOSTS =
  /^(?:localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|api|worker|translator|connectors|mcp|web|postgres|proxy|proxy-tls|sftp-gateway|prometheus|alertmanager|node-exporter|(?:[a-z0-9-]+\.)*(?:ghcr\.io|github\.com|docker\.com|docker\.io|letsencrypt\.org|npmjs\.org|postgresql\.org))$/i;
const PUBLIC_REPOSITORIES = /^(?:ghcr\.io\/imapanda|(?:www\.)?github\.com\/imapanda\/libredi)\b/i;

/** Addresses of no one in particular: this machine and private networks, kept as they are. */
const LOCAL_IPV4 = /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;

/** An address with its host and its path replaced, unless it is one of Libredi's own. */
function address(known: Known, scheme: string, rest: string): string {
  const trailing = /[.,;:]+$/.exec(rest)?.[0] ?? "";
  const body = rest.slice(0, rest.length - trailing.length);
  const at = body.lastIndexOf("@", body.search(/[/?#]|$/));
  const [authority = "", ...path] = body.slice(at + 1).split(/(?=[/?#])/);
  const user = at < 0 ? "" : "[user]@";
  const [, host = authority, port = ""] = /^(.*?)(:\d+)?$/.exec(authority) ?? [];
  if (user === "" && PUBLIC_REPOSITORIES.test(body)) return `${scheme}://${body}${trailing}`;
  // A name that was replaced already ([host-2]) stays.
  const shown = PUBLIC_HOSTS.test(host) || host.startsWith("[") ? host : known.alias("host", host);
  return `${scheme}://${user}${shown}${port}${path.length === 0 ? "" : "/[path]"}${trailing}`;
}

/** Free text with its secrets, the names and the addresses of people, and any document removed. */
export function scrubText(known: Known, text: string): string {
  let out = known.replace(text);
  for (const { pattern } of SECRET_SHAPES) {
    out = out.replace(pattern, (match) => {
      const kept = /^([a-z0-9_-]*["']?\s*[=:]\s*)/i.exec(match)?.[1];
      // `password=…` keeps its name; `scheme://user:password@` keeps nothing of the user.
      return kept === undefined || match.includes("://") ? "[secret]" : `${kept}[secret]`;
    });
  }
  out = out.replace(DOCUMENT_SHAPES, "[document]");
  out = out.replace(ADDRESS, (_, scheme: string, rest: string) => address(known, scheme, rest));
  out = out.replace(EMAIL, (match) => known.alias("email", match));
  out = out.replace(IPV4, (match) =>
    LOCAL_IPV4.test(match) ? match : known.alias("address", match),
  );
  out = out.replace(IPV6, (match) =>
    /^(?:::1?|fe80:.*|f[cd][0-9a-f]{2}:.*)$/i.test(match) ? match : known.alias("address", match),
  );
  for (const run of opaqueRuns(out)) out = out.replaceAll(run, "[opaque]");
  return out.replace(LONG_NUMBER, "[number]");
}
