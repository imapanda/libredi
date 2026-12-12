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
export function decodeFile(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("latin1").decode(bytes);
  }
}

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
 * (default `'`, release character `?`), keeping the bytes exactly: this is a view, not a
 * parse. Line breaks between segments are dropped. Offsets count bytes in UTF-8.
 */
export function splitSegments(text: string, limit = 5000): DisplaySegment[] {
  const una = text.startsWith("UNA") && text.length >= 9 ? text.slice(3, 9) : undefined;
  const release = una?.[3] ?? "?";
  const terminator = una?.[5] ?? "'";
  const encoder = new TextEncoder();
  const segments: DisplaySegment[] = [];
  let start = 0;
  let offset = 0;
  for (let i = 0; i < text.length && segments.length < limit; i++) {
    const char = text[i];
    if (char === release && release !== " ") {
      i++;
      continue;
    }
    if (char === terminator || (una !== undefined && i === 8)) {
      const raw = text.slice(start, i + 1);
      const shown = raw.replace(/^[\r\n]+/, "");
      segments.push({
        text: shown,
        offset: offset + encoder.encode(raw.slice(0, raw.length - shown.length)).length,
      });
      offset += encoder.encode(raw).length;
      start = i + 1;
    }
  }
  const rest = text.slice(start).replace(/^[\r\n]+/, "");
  if (rest !== "" && segments.length < limit) segments.push({ text: rest, offset });
  return segments;
}
