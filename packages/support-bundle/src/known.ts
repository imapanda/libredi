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

/** A shorter value is in too many words to be replaced: it is left to the patterns. */
const SHORTEST = { secret: 4, name: 3 } as const;
/** From this length on, a secret is found inside other characters too. */
const LONG_SECRET = 8;

/**
 * Words that every bundle holds: the services, the tools, the two environments. A partner, a host or a
 * token of that name is not told from them, and replacing them would leave nothing to read.
 */
const VOCABULARY = new Set([
  ...["api", "worker", "translator", "connectors", "mcp", "web", "proxy", "proxy-tls", "migrate"],
  ...["postgres", "postgresql", "sftp-gateway", "sftpgo", "caddy", "prometheus", "alertmanager"],
  ...[
    "libredi",
    "support",
    "bundle",
    "logs",
    "config",
    "backups",
    "backup",
    "data",
    "docker",
    "compose",
    "test",
    "production",
  ],
  ...["edi", "erp", "server", "localhost", "host", "user", "admin", "root", "main", "default"],
  ...["sftp", "ftp", "folder", "imap", "smtp", "webhook", "mail", "email", "in", "out", "none"],
  ...["endpoint", "partner", "message", "messages", "level", "error", "info", "time", "status"],
]);

/** A name that says nothing of anyone: a word of the bundle, or a small number, as a count is. */
function tooCommon(value: string): boolean {
  return (
    value.length < SHORTEST.name || VOCABULARY.has(value.toLowerCase()) || /^\d{1,5}$/.test(value)
  );
}

/** The ways a name is written: with or without its accents, and as one word in a file or a host. */
function writings(name: string): string[] {
  const all = new Set<string>();
  const plain = name.normalize("NFD").replace(/\p{M}+/gu, "");
  for (const form of [name, name.normalize("NFC"), name.normalize("NFD"), plain]) {
    all.add(form);
    const words = form.split(/[\s_.-]+/).filter((word) => word !== "");
    if (words.length > 1)
      for (const between of [" ", "-", "_", ".", "", "+", "%20"]) all.add(words.join(between));
  }
  return [...all].filter((form) => !tooCommon(form));
}

/** The ways a secret is written in a log line, an address or a configuration. */
function spellings(secret: string): string[] {
  const all = new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret)]);
  // A short value written in hexadecimal or base64 would be too short a run to tell from a word.
  if (secret.length >= LONG_SECRET) {
    const bytes = Buffer.from(secret, "utf8");
    all.add(bytes.toString("base64").replace(/={1,2}$/, ""));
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

interface Entry {
  readonly replacement: string;
  /** Only as a whole word: a name, or a secret so short that it is part of words. */
  readonly word: boolean;
}

/** The values that start with the same characters: what replaces each, and how long they are. */
interface Start {
  readonly entries: Map<string, Entry>;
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
    const add = (text: string, entry: Entry) => {
      const key = lowerCase(text);
      if (seen.has(key)) return;
      seen.add(key);
      const first = key.slice(0, SHORTEST.name);
      const start = this.#starts.get(first) ?? { entries: new Map(), lengths: [] };
      start.entries.set(key, entry);
      this.#starts.set(first, start);
    };
    for (const secret of secrets) {
      if (secret.length < SHORTEST.secret) continue;
      for (const spelling of spellings(secret)) {
        add(spelling, { replacement: "[secret]", word: spelling.length < LONG_SECRET });
      }
    }
    // In the order of their digests: a number says nothing of where the name comes in the alphabet.
    const sorted = [...names]
      .map(({ kind, value }) => ({ kind, value: value.trim() }))
      .filter(({ value }) => !tooCommon(value))
      .map((name) => ({ ...name, rank: this.#digest(name.kind, name.value) }))
      .sort(
        (x, y) =>
          NAME_KINDS.indexOf(x.kind) - NAME_KINDS.indexOf(y.kind) ||
          (x.rank < y.rank ? -1 : x.rank > y.rank ? 1 : 0),
      );
    const counts = new Map<NameKind, number>();
    for (const { kind, value } of sorted) {
      if (seen.has(lowerCase(value))) continue;
      const number = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, number);
      const pseudonym = `[${kind}-${number}]`;
      // A number as long as an identifier is one wherever it is.
      for (const form of writings(value)) {
        add(form, { replacement: pseudonym, word: !/^\d{12,}$/.test(form) });
      }
      this.#pseudonyms.push({ kind, value, pseudonym });
    }
    for (const start of this.#starts.values()) {
      const lengths = new Set([...start.entries.keys()].map((text) => text.length));
      start.lengths = [...lengths].sort((x, y) => y - x);
    }
  }

  /** What each pseudonym stands for, for the person who runs the installation. */
  get pseudonyms(): readonly { kind: NameKind; value: string; pseudonym: string }[] {
    return this.#pseudonyms;
  }

  #digest(kind: string, value: string): string {
    return createHmac("sha256", this.#salt)
      .update(`${kind}\0${lowerCase(value)}`)
      .digest("hex");
  }

  /** A pseudonym for a value met on the way: the same value gets the same one in the whole bundle. */
  alias(kind: string, value: string): string {
    return `[${kind}-${this.#digest(kind, value).slice(0, 6)}]`;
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
      const entry = start?.entries.get(value);
      if (entry !== undefined && (!entry.word || wholeWord(lower, at, length))) {
        return { length, replacement: entry.replacement };
      }
    }
    return undefined;
  }

  /** Whether a known value is left in a text. */
  has(text: string): boolean {
    return this.replace(text) !== text;
  }
}

/** Whether no letter or digit touches the characters at a position. */
function wholeWord(text: string, at: number, length: number): boolean {
  const before = text[at - 1];
  const after = text[at + length];
  return (before === undefined || !WORD.test(before)) && (after === undefined || !WORD.test(after));
}
