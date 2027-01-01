import { createHmac } from "node:crypto";

/*
 * What an installation knows to be secret or to name someone: the values of its settings and of its
 * secret files, the partners, their identifiers, the endpoints, the hosts. Each is replaced wherever
 * it appears, before any pattern is tried: a password that looks like a word is found all the same.
 */

/** What a value names, and the pseudonym it gets: `partner-3`. */
export const NAME_KINDS = [
  "partner",
  "identifier",
  "endpoint",
  "flow",
  "mapping",
  "token",
  "sftp-user",
  "user",
  "host",
  "folder",
] as const;
export type NameKind = (typeof NAME_KINDS)[number];

export interface Name {
  readonly kind: NameKind;
  readonly value: string;
}

/** A shorter value is in too many words to be replaced: it is refused, or left to the patterns. */
const SHORTEST = { secret: 4, name: 3 } as const;

/** The ways a secret is written in a log line, an address or a configuration. */
function spellings(secret: string): string[] {
  const all = new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]);
  // A short value written in hexadecimal or base64 would be too short a run to tell from a word.
  if (secret.length >= 8) {
    const bytes = Buffer.from(secret, "utf8");
    all.add(bytes.toString("base64").replace(/=+$/, ""));
    all.add(bytes.toString("base64url"));
    all.add(bytes.toString("hex"));
  }
  return [...all];
}

/**
 * The secrets a setting or a secret file holds: its whole value, each line of a file of several (a
 * private key), each part of a list of keys (`id:key,id:key`), and the password of an address.
 */
export function secretsOf(value: string): string[] {
  const trimmed = value.trim();
  const found = new Set<string>();
  if (trimmed === "") return [];
  const address = /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:([^\s@]+)@/i.exec(trimmed);
  if (address !== null) {
    const password = address[1] as string;
    found.add(password);
    try {
      found.add(decodeURIComponent(password));
    } catch {
      // Not an encoded password: as it is written.
    }
    return [...found].filter((s) => s.length >= SHORTEST.secret);
  }
  for (const line of trimmed.split(/[\r\n]+/)) {
    found.add(line.trim());
    for (const part of line.split(/[\s,:]+/)) if (part.length >= 12) found.add(part);
  }
  if (!/[\r\n]/.test(trimmed)) found.add(trimmed);
  return [...found].filter((s) => s.length >= SHORTEST.secret && !/^-----(BEGIN|END) /.test(s));
}

/**
 * The secrets of a setting whose name speaks of one (`..._PASSWORD`, `..._PER_TOKEN`): a switch or a
 * small number there is a choice, and would be replaced in every sentence that says `false` or 1200.
 */
export function secretsOfSetting(value: string): string[] {
  return /^(?:true|false|yes|no|on|off|none|null|\d{1,5})$/i.test(value.trim())
    ? []
    : secretsOf(value);
}

const WORD = /[\p{L}\p{N}]/u;

/** The values that start with the same characters: what replaces each, and how long they are. */
interface Start {
  readonly replacements: Map<string, string>;
  /** The longest first, so that `retail-sftp` is found before `retail`. */
  lengths: number[];
}

/**
 * A text in lower case, each character at the place it had. Some characters have a lower case of
 * another length (İ), which would shift all that follows: they stay as they are.
 */
function lowerCase(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return Array.from({ length: text.length }, (_, i) => {
    const character = text[i] as string;
    const low = character.toLowerCase();
    return low.length === 1 ? low : character;
  }).join("");
}

/**
 * Finds the known values of a text in one pass, whatever their number: the entries that can start at
 * a position are those of its first characters. 500 partners and their identifiers make thousands of
 * values, and a day of logs millions of characters.
 */
export class Known {
  readonly #starts = new Map<string, Start>();
  readonly #pseudonyms: { kind: NameKind; value: string; pseudonym: string }[] = [];
  readonly #salt: string;

  /**
   * @param salt random for each bundle, and thrown away: two bundles cannot be compared, and a
   * pseudonym of {@link alias} cannot be found by trying values.
   */
  constructor(secrets: Iterable<string>, names: Iterable<Name>, salt: string) {
    this.#salt = salt;
    const seen = new Set<string>();
    const add = (text: string, replacement: string) => {
      const key = lowerCase(text);
      if (seen.has(key)) return;
      seen.add(key);
      const first = key.slice(0, SHORTEST.name);
      const start = this.#starts.get(first) ?? { replacements: new Map(), lengths: [] };
      start.replacements.set(key, replacement);
      this.#starts.set(first, start);
    };
    for (const secret of secrets) {
      if (secret.length < SHORTEST.secret) continue;
      for (const spelling of spellings(secret)) add(spelling, "[secret]");
    }
    const sorted = [...names]
      .map(({ kind, value }) => ({ kind, value: value.trim() }))
      .filter(({ value }) => value.length >= SHORTEST.name)
      .sort(
        (a, b) =>
          NAME_KINDS.indexOf(a.kind) - NAME_KINDS.indexOf(b.kind) ||
          (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
      );
    const counts = new Map<NameKind, number>();
    for (const { kind, value } of sorted) {
      if (seen.has(lowerCase(value))) continue;
      const number = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, number);
      const pseudonym = `[${kind}-${number}]`;
      add(value, pseudonym);
      this.#pseudonyms.push({ kind, value, pseudonym });
    }
    for (const start of this.#starts.values()) {
      const lengths = new Set([...start.replacements.keys()].map((text) => text.length));
      start.lengths = [...lengths].sort((x, y) => y - x);
    }
  }

  /** What each pseudonym stands for, for the person who runs the installation. */
  get pseudonyms(): readonly { kind: NameKind; value: string; pseudonym: string }[] {
    return this.#pseudonyms;
  }

  /** A pseudonym for a value met on the way: the same value gets the same one in the whole bundle. */
  alias(kind: string, value: string): string {
    const digest = createHmac("sha256", this.#salt).update(`${kind}\0${lowerCase(value)}`);
    return `[${kind}-${digest.digest("hex").slice(0, 6)}]`;
  }

  /** The text with each known value replaced, as a whole word, whatever its case. */
  replace(text: string): string {
    const lower = lowerCase(text);
    let out = "";
    let copied = 0;
    for (let i = 0; i + SHORTEST.name <= lower.length; ) {
      const found = this.#at(lower, i);
      if (found === undefined) {
        i += 1;
        continue;
      }
      out += text.slice(copied, i) + found.replacement;
      i += found.length;
      copied = i;
    }
    return out + text.slice(copied);
  }

  /** The longest known value at a position. */
  #at(lower: string, at: number): { length: number; replacement: string } | undefined {
    const start = this.#starts.get(lower.slice(at, at + SHORTEST.name));
    for (const length of start?.lengths ?? []) {
      const value = lower.slice(at, at + length);
      const replacement = start?.replacements.get(value);
      if (replacement !== undefined && bounded(lower, at, value)) return { length, replacement };
    }
    return undefined;
  }

  /** Whether a known value is left in a text. */
  has(text: string): boolean {
    return this.replace(text) !== text;
  }
}

/**
 * Whether the match is a whole word. A long value is a match anywhere: a random secret or a GLN
 * stuck to other characters is still that secret.
 */
function bounded(text: string, at: number, value: string): boolean {
  if (value.length >= 12) return true;
  const before = text[at - 1];
  const after = text[at + value.length];
  return (before === undefined || !WORD.test(before)) && (after === undefined || !WORD.test(after));
}
