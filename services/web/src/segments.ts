/** One segment of an EDIFACT file, for display: its text and where it starts in the file. */
export interface DisplaySegment {
  readonly text: string;
  /** Offset of its first byte in the file. */
  readonly offset: number;
}

/**
 * The text of a file, as UTF-8 when it is valid UTF-8 (UNOW, plain ASCII), otherwise as
 * Latin-1 (UNOB, UNOC), so that every byte shows as something.
 */
function decode(bytes: Uint8Array): { readonly text: string; readonly utf8: boolean } {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), utf8: true };
  } catch {
    return { text: new TextDecoder("latin1").decode(bytes), utf8: false };
  }
}

export const decodeFile = (bytes: Uint8Array): string => decode(bytes).text;

/** The bytes of a byte order mark of UTF-8, which the decoder drops from the text. */
const markSize = (bytes: Uint8Array): number =>
  bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;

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

/**
 * Splits an EDIFACT file after each segment terminator, as the UNA service string advice says
 * (default `'`, release character `?`): this is a view, not a parse. Line breaks between segments
 * are dropped. Offsets count the bytes of the file as received, whatever its character set, as the
 * problems of the validator and of the worker do (#588): an accented character is one byte of a
 * Latin-1 file, and two of a UTF-8 one.
 */
export function splitSegments(bytes: Uint8Array, limit = 5000): DisplaySegment[] {
  const { text, utf8 } = decode(bytes);
  const encoder = new TextEncoder();
  const sizeOf = (part: string) => (utf8 ? encoder.encode(part).length : part.length);
  const una = text.startsWith("UNA") && text.length >= 9 ? text.slice(3, 9) : undefined;
  const release = una?.[3] ?? "?";
  const terminator = una?.[5] ?? "'";
  const segments: DisplaySegment[] = [];
  let start = 0;
  let offset = utf8 ? markSize(bytes) : 0;
  const push = (raw: string) => {
    const shown = raw.replace(/^[\r\n]+/, "");
    const skipped = sizeOf(raw.slice(0, raw.length - shown.length));
    if (shown !== "") segments.push({ text: shown, offset: offset + skipped });
    offset += skipped + sizeOf(shown);
  };
  for (let i = 0; i < text.length && segments.length < limit; i++) {
    const char = text[i];
    if (char === release && release !== " ") {
      i++;
      continue;
    }
    if (char === terminator || (una !== undefined && i === 8)) {
      push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (segments.length < limit) push(text.slice(start));
  return segments;
}
