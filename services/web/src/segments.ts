/** One segment of an EDIFACT file, for display: its text and where it starts in the file. */
export interface DisplaySegment {
  readonly text: string;
  /** Offset of its first byte in the file. */
  readonly offset: number;
}

/**
 * The text of a file, as UTF-8 when it is valid UTF-8 (UNOW, plain ASCII), otherwise as
 * Latin-1 (UNOB, UNOC), so that every byte shows as something. `more` when these bytes are the
 * beginning of a file: a character the cut splits is then left out.
 */
function decode(
  bytes: Uint8Array,
  more = false,
): { readonly text: string; readonly utf8: boolean } {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    return { text: decoder.decode(bytes, { stream: more }), utf8: true };
  } catch {
    return { text: new TextDecoder("latin1").decode(bytes), utf8: false };
  }
}

export const decodeFile = (bytes: Uint8Array): string => decode(bytes).text;

/**
 * The first `characters` characters of a file, decoding at most the bytes they can take (four
 * each in UTF-8): a large file is not decoded whole to show its beginning. A character the cut
 * splits is left out, not shown as a wrong one.
 */
export function decodeStart(
  bytes: Uint8Array,
  characters: number,
): { text: string; truncated: boolean } {
  const cut = bytes.subarray(0, characters * 4);
  const more = cut.byteLength < bytes.byteLength;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(cut, { stream: more });
  } catch {
    text = new TextDecoder("latin1").decode(cut);
  }
  return { text: text.slice(0, characters), truncated: more || text.length > characters };
}

/** Read at first, then four times as much while the rows are not all found. */
const FIRST_READ = 1024 * 1024;
/** Shown of one segment at most: a file that is not EDIFACT may be a single one of 50 MiB. */
const MOST_CHARACTERS = 10_000;

/**
 * Splits an EDIFACT file after each segment terminator, as the UNA service string advice says
 * (default `'`, release character `?`), which each interchange may have: this is a view, not a
 * parse. Line breaks between segments are dropped. Offsets count the bytes of the file as received,
 * whatever its character set, as the problems of the validator and of the worker do (#588): an
 * accented character is one byte of a Latin-1 file, and two of a UTF-8 one. Only the beginning of a
 * large file is read, as far as the rows asked for go.
 */
export function splitSegments(bytes: Uint8Array, limit = 5000): DisplaySegment[] {
  for (let size = FIRST_READ; ; size *= 4) {
    const more = size < bytes.byteLength;
    const segments = splitStart(bytes.subarray(0, size), more, limit);
    if (!more || segments.length >= limit) return segments;
  }
}

/** The segments of the beginning of a file; without the last one when it goes on after it. */
function splitStart(bytes: Uint8Array, more: boolean, limit: number): DisplaySegment[] {
  // As the tokenizer: a byte order mark, then line breaks, may come before the first segment.
  const mark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const { text, utf8 } = decode(bytes.subarray(mark), more);
  const encoder = new TextEncoder();
  const sizeOf = (part: string) => (utf8 ? encoder.encode(part).length : part.length);
  let release: string | undefined = "?";
  let terminator: string | undefined = "'";
  const segments: DisplaySegment[] = [];
  let start = 0;
  let offset = mark;
  const push = (raw: string) => {
    const shown = raw.replace(/^[\r\n]+/, "");
    const skipped = sizeOf(raw.slice(0, raw.length - shown.length));
    if (shown !== "") {
      const cut = shown.length > MOST_CHARACTERS;
      segments.push({
        text: cut ? `${shown.slice(0, MOST_CHARACTERS)}…` : shown,
        offset: offset + skipped,
      });
    }
    offset += skipped + sizeOf(shown);
  };
  /** Where the segment being read begins, after the line breaks before it; undefined until then. */
  let begun: number | undefined;
  for (let i = 0; i < text.length && segments.length < limit; i++) {
    const char = text[i];
    if (begun === undefined) {
      if (char === "\r" || char === "\n") continue;
      begun = i;
      // Each interchange of a file may have its own service characters.
      if (text.startsWith("UNA", i) && text.length >= i + 9) {
        release = text[i + 6];
        terminator = text[i + 8];
        i += 8;
        push(text.slice(start, i + 1));
        start = i + 1;
        begun = undefined;
        continue;
      }
    }
    if (char === release && release !== " ") {
      i++;
      continue;
    }
    if (char === terminator) {
      // The next interchange has the default ones again, unless it says others.
      if (text.startsWith("UNZ", begun)) {
        release = "?";
        terminator = "'";
      }
      push(text.slice(start, i + 1));
      start = i + 1;
      begun = undefined;
    }
  }
  if (!more && segments.length < limit) push(text.slice(start));
  return segments;
}
