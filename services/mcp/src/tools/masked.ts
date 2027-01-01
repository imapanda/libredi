import { createHash } from "node:crypto";

/**
 * An address as an assistant reads it: where it goes, without its user, its path and its query,
 * which are often its credential, and a short digest of the whole, which tells two addresses of one
 * host apart. The api gives the whole address to an admin, who types it in the console; an assistant
 * reads for its model too (ADR 8).
 */
export function maskedUrl(url: string): string {
  const digest = createHash("sha256").update(url).digest("hex").slice(0, 12);
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}/…#${digest}`;
  } catch {
    return `…#${digest}`;
  }
}

/** An address of any scheme, `https:` also without its slashes, as a URL is read. */
const ADDRESS = /^\s*(?:https?:|[a-z][a-z0-9+.-]*:\/\/)/i;

/** Settings are nested 16 levels at most: the api refuses deeper ones. */
const DEPTH = 32;

/** The same value, each text in it changed, whatever its name and its depth. */
function eachText(value: unknown, change: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return change(value);
  if (value === null || typeof value !== "object" || depth > DEPTH) return value;
  if (Array.isArray(value)) return value.map((item) => eachText(item, change, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, eachText(item, change, depth + 1)]),
  );
}

type Settings = Readonly<Record<string, unknown>>;

/** The settings of an endpoint as an assistant reads them: every address in them masked. */
export const maskedSettings = (settings: Settings): Record<string, unknown> =>
  eachText(settings, (text) => (ADDRESS.test(text) ? maskedUrl(text) : text)) as Record<
    string,
    unknown
  >;

/** What an assistant gives, each address it gives back as it read it replaced by the one saved. */
export function unmaskedSettings(given: Settings, saved: Settings): Record<string, unknown> {
  const addresses = new Map<string, string>();
  eachText(saved, (text) => {
    if (ADDRESS.test(text)) addresses.set(maskedUrl(text), text);
    return text;
  });
  return eachText(given, (text) => addresses.get(text) ?? text) as Record<string, unknown>;
}

/** Whether a masked address is left in settings: it is none of those saved, and goes nowhere. */
export function hasMasked(settings: unknown): boolean {
  let found = false;
  eachText(settings, (text) => {
    found ||= /…(?:#[0-9a-f]{12})?$/.test(text);
    return text;
  });
  return found;
}
