import { createHash } from "node:crypto";
import {
  isSecretReference,
  namesASecret,
  opensALogin,
  saysWhoLogsIn,
} from "./configuration/service.ts";

/** Where a URL goes, without its user, its path and its query, often its credential (#149). */
export function maskedUrl(url: string): string {
  try {
    const { protocol, host } = new URL(url);
    return `${protocol}//${host}/…`;
  } catch {
    return "…";
  }
}

/**
 * The same with a short digest of the whole, which tells two addresses of one host apart: for an
 * assistant, which gives the channels of the alerts back to change one (ADR 8).
 */
export const digestedUrl = (url: string): string =>
  `${maskedUrl(url)}#${createHash("sha256").update(url).digest("hex").slice(0, 12)}`;

/** A text that begins with an address, of any scheme or of none (`//host/…`): it is one, whole. */
const STARTS = /^\s*(?:https?:|(?:[a-z][a-z0-9+.-]*:)?\/\/)/i;

/**
 * An address of any scheme in a text, `https:` also without its slashes, as a URL is read. A scheme is
 * short: a long text is read once, whatever it holds.
 */
const ADDRESS = /(?:\bhttps?:|\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s"'<>]+/gi;

/** A text with each address in it masked; one without an address is as it is. */
const maskedText = (text: string): string => {
  if (STARTS.test(text)) return maskedUrl(text);
  const masked = text.replace(ADDRESS, maskedUrl);
  return masked === text ? text : masked.trim();
};

/** Whether a text is masked or has a masked address: nothing is written with this character there. */
export const isMasked = (text: string): boolean =>
  text.includes("…") &&
  (text.trim() === "…" ||
    text.split(/\s+/).some((word) => {
      const start = word.search(/https?:|:\/\//i);
      return start !== -1 && word.lastIndexOf("…") > start;
    }));

type Settings = Readonly<Record<string, unknown>>;

/**
 * The settings of an endpoint as a caller who may not change them reads them, and an assistant,
 * whatever the depth: every address without its user, its path and its query (#469), and nothing of
 * a value that is refused today for its name (`checkSettings`): one saved before the rule may hold a
 * secret.
 */
export function maskedSettings(settings: Settings): Record<string, unknown> {
  /** What is not the name of a secret elsewhere, nor a yes or no, is the secret. */
  const hidden = (value: unknown): unknown =>
    value === null || typeof value === "boolean" || isSecretReference(value) ? value : "…";
  const masked = (value: unknown): unknown => {
    if (typeof value === "string") return maskedText(value);
    if (Array.isArray(value)) return value.map(masked);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => {
        if (opensALogin(name, item)) {
          const parts = Object.entries(item);
          return [
            name,
            Object.fromEntries(
              parts.map(([part, said]) => [
                part,
                saysWhoLogsIn(part) ? masked(said) : hidden(said),
              ]),
            ),
          ];
        }
        return [name, namesASecret(name) ? hidden(item) : masked(item)];
      }),
    );
  };
  return masked(settings) as Record<string, unknown>;
}

/** What a value has under a name, or at a place: undefined when it has nothing there. */
const at = (value: unknown, name: string | number): unknown =>
  value !== null && typeof value === "object" && Object.hasOwn(value, name)
    ? (value as Record<string | number, unknown>)[name]
    : undefined;

/**
 * What an assistant gives, with each value it gives back as it read it, and where it read it, as it is
 * saved. Put elsewhere it stays masked (`hasMasked`), and is refused: the address of one setting would
 * otherwise go to whoever another setting names. Settings are nested 16 levels at most.
 */
export function givenBack(given: Settings, saved: Settings): Record<string, unknown> {
  const back = (value: unknown, there: unknown, read: unknown, depth: number): unknown => {
    if (typeof value === "string") return value === read && isMasked(value) ? there : value;
    if (value === null || typeof value !== "object" || depth > 32) return value;
    const one = (item: unknown, name: string | number) =>
      back(item, at(there, name), at(read, name), depth + 1);
    if (Array.isArray(value)) return value.map(one);
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, one(item, name)]));
  };
  return back(given, saved, maskedSettings(saved), 0) as Record<string, unknown>;
}

/** Whether something masked is left in settings: it is none of those saved, and goes nowhere. */
export function hasMasked(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return isMasked(value);
  if (value === null || typeof value !== "object" || depth > 32) return false;
  return Object.values(value).some((item) => hasMasked(item, depth + 1));
}
