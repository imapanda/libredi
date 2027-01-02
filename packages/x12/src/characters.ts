import { characterLength } from "./encoding.ts";
import type { IssueSink } from "./envelope.ts";
import { describeByte } from "./errors.ts";
import { holdsDelimiter, type Segment } from "./segments.ts";

/** Whether no component separator follows before the value's element, or its repetition, ends. */
function isSimple({ interchange, end }: Segment, from: number): boolean {
  const { source, delimiters } = interchange;
  for (let at = from; at < end - 1; at++) {
    const byte = source[at];
    if (byte === delimiters.component) {
      return false;
    }
    if (byte === delimiters.element || byte === delimiters.repetition) {
      return true;
    }
  }
  return true;
}

/**
 * Reports the values of a segment that hold a control character, or bytes that are not text in the
 * encoding of the interchange: one issue for each value, at its first bad character. One pass over the
 * bytes, and nothing is made for a value that is fine.
 */
export function checkCharacters(segment: Segment, sink: IssueSink): void {
  const { interchange } = segment;
  const { source, delimiters, encoding } = interchange;
  const whole = segment.tag === "ISA";
  const end = segment.end - 1;
  let element = 0;
  let repetition = 1;
  let component = 1;
  let reported = false;
  let at = segment.start + segment.tag.length;
  while (at < end) {
    const byte = source[at] as number;
    if (byte === delimiters.element) {
      element++;
      repetition = 1;
      component = 1;
      reported = false;
      at++;
      continue;
    }
    if (whole && holdsDelimiter(element, delimiters)) {
      at++;
      continue;
    }
    if (!whole && (byte === delimiters.repetition || byte === delimiters.component)) {
      if (byte === delimiters.repetition) {
        repetition++;
        component = 1;
      } else {
        component++;
      }
      reported = false;
      at++;
      continue;
    }
    const length = characterLength(source, at, end, encoding);
    if (length < 0 && !reported) {
      reported = true;
      sink.add(
        {
          code: "INVALID_CHARACTER",
          segment: segment.number,
          tag: segment.tag,
          element,
          component: whole || (component === 1 && isSimple(segment, at)) ? null : component,
          repetition: repetition === 1 ? null : repetition,
          expected: `${encoding} text without control characters`,
          found: describeByte(byte),
          offset: at,
        },
        interchange,
      );
    }
    at += Math.abs(length);
  }
}
