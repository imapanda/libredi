import { createHash } from "node:crypto";

/**
 * An address of any scheme in a text, `https:` also without its slashes, as a URL is read. A scheme is
 * short: a long text is read once, whatever it holds.
 */
const ADDRESS = /(?:\bhttps?:|\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s"'<>]+/gi;

/** Where an address goes, without its user, its path and its query, often its credential. */
function destination(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}/…`;
  } catch {
    return "…";
  }
}

/**
 * The address of a webhook as an assistant reads it: where it goes, and a short digest of the whole,
 * which tells two addresses of one host apart. The api gives the whole address to an admin, who types
 * it in the console; an assistant reads for its model too (ADR 8).
 */
export const maskedUrl = (url: string): string =>
  `${destination(url)}#${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;

/** A text with each address in it masked. */
const maskedText = (text: string): string => text.replace(ADDRESS, destination);

/** Whether a text has a masked address: no address is written with this character. */
export const isMasked = (text: string): boolean =>
  text.includes("…") &&
  text.split(/\s+/).some((word) => {
    const start = word.search(/https?:|:\/\//i);
    return start !== -1 && word.lastIndexOf("…") > start;
  });

/** Settings are nested 16 levels at most: the api refuses deeper ones. */
const DEPTH = 32;

/**
 * The same value with each text in it changed, given the text another value has in the same place;
 * undefined when it has none there.
 */
function eachText(
  value: unknown,
  other: unknown,
  change: (text: string, there: string | undefined) => string,
  depth = 0,
): unknown {
  if (typeof value === "string")
    return change(value, typeof other === "string" ? other : undefined);
  if (value === null || typeof value !== "object" || depth > DEPTH) return value;
  const at = (name: string | number): unknown =>
    other !== null && typeof other === "object" && Object.hasOwn(other, name)
      ? (other as Record<string | number, unknown>)[name]
      : undefined;
  if (Array.isArray(value)) {
    return value.map((item, index) => eachText(item, at(index), change, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      name,
      eachText(item, at(name), change, depth + 1),
    ]),
  );
}

type Settings = Readonly<Record<string, unknown>>;

/** The settings of an endpoint as an assistant reads them: every address in them masked. */
export const maskedSettings = (settings: Settings): Record<string, unknown> =>
  eachText(settings, undefined, maskedText) as Record<string, unknown>;

/**
 * What an assistant gives, with each address it gives back as it read it, and where it read it, as it
 * is saved. Put elsewhere it stays masked, and is refused: the address of one setting would otherwise
 * go to whoever another setting names.
 */
export const unmaskedSettings = (given: Settings, saved: Settings): Record<string, unknown> =>
  eachText(given, saved, (text, there) =>
    there !== undefined && isMasked(text) && maskedText(there) === text ? there : text,
  ) as Record<string, unknown>;

/** Whether a masked address is left in settings: it is none of those saved, and goes nowhere. */
export function hasMasked(settings: unknown): boolean {
  let found = false;
  eachText(settings, undefined, (text) => {
    found ||= isMasked(text);
    return text;
  });
  return found;
}
