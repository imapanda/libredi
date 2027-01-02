import { describeByte } from "./errors.ts";

/*
 * The ISA segment, which opens an interchange, is the one segment with fixed widths: 106 bytes from
 * its tag to its terminator, always. That is how a reader that knows nothing of the file yet finds
 * the delimiters, which ISA declares by using them: the character after the tag separates the
 * elements, the eleventh element is the repetition separator, the sixteenth the component separator,
 * and the character after it ends the segment.
 */

/** The characters that cut an interchange into segments, elements and components, as bytes. */
export interface Delimiters {
  readonly element: number;
  readonly component: number;
  /** Null when the eleventh element of ISA holds a letter, a digit or a space, as older versions do. */
  readonly repetition: number | null;
  readonly terminator: number;
}

/** What the serializer uses when it is not told: `*`, `:`, `^` and `~`. */
export const DEFAULT_DELIMITERS: Delimiters = {
  element: 0x2a,
  component: 0x3a,
  repetition: 0x5e,
  terminator: 0x7e,
};

interface IsaField {
  readonly width: number;
  /** What the element holds, in our words, for messages. */
  readonly name: string;
  /** May be blank: there is often nothing to say. */
  readonly optional?: true;
}

/** The 16 elements of ISA: the width of each, which the syntax fixes, and a name for messages. */
export const ISA_FIELDS: readonly IsaField[] = [
  { width: 2, name: "the kind of authorization" },
  { width: 10, name: "the authorization", optional: true },
  { width: 2, name: "the kind of password" },
  { width: 10, name: "the password", optional: true },
  { width: 2, name: "the kind of sender identifier" },
  { width: 15, name: "the sender" },
  { width: 2, name: "the kind of receiver identifier" },
  { width: 15, name: "the receiver" },
  { width: 6, name: "the date" },
  { width: 4, name: "the time" },
  { width: 1, name: "the repetition separator", optional: true },
  { width: 5, name: "the version of the envelope" },
  { width: 9, name: "the interchange control number" },
  { width: 1, name: "the request for an acknowledgement" },
  { width: 1, name: "whether this is a test" },
  { width: 1, name: "the component separator" },
];

/** Positions, from 1, of the two elements of ISA that hold a delimiter. */
export const ISA_REPETITION = 11;
export const ISA_COMPONENT = 16;

/** Offset in the segment of the first byte of each element of ISA, in order. */
export const ISA_STARTS: readonly number[] = ISA_FIELDS.map((_field, i) =>
  ISA_FIELDS.slice(0, i).reduce((at, field) => at + field.width + 1, 4),
);

/** From the tag of ISA to its terminator, included. */
export const ISA_LENGTH = (ISA_STARTS[ISA_COMPONENT - 1] as number) + 2;

const LF = 0x0a;
const CR = 0x0d;

const isLetterOrDigit = (byte: number): boolean =>
  (byte >= 0x30 && byte <= 0x39) ||
  (byte >= 0x41 && byte <= 0x5a) ||
  (byte >= 0x61 && byte <= 0x7a);

/**
 * Why a byte cannot be a delimiter, or null. Letters, digits and spaces are data, and a byte outside
 * ASCII can be a part of a character. Control characters are allowed, as some partners use the
 * separators that ASCII has for this (0x1C to 0x1F); a line break can only end a segment, since line
 * breaks between segments are skipped.
 */
export function delimiterProblem(byte: number, isTerminator: boolean): string | null {
  if (
    !Number.isInteger(byte) ||
    byte < 1 ||
    byte > 0x7e ||
    byte === 0x20 ||
    isLetterOrDigit(byte)
  ) {
    return "it must be a punctuation mark or a control character";
  }
  if ((byte === LF || byte === CR) && !isTerminator) {
    return "a line break can only end a segment";
  }
  return null;
}

const ROLES = ["element", "component", "repetition", "terminator"] as const;

const ROLE_NAMES: Readonly<Record<(typeof ROLES)[number], string>> = {
  element: "element separator",
  component: "component separator",
  repetition: "repetition separator",
  terminator: "segment terminator",
};

/** What is wrong with a set of delimiters, and which one it is about, or null. */
export function delimitersProblem(
  delimiters: Delimiters,
): { readonly role: (typeof ROLES)[number]; readonly reason: string } | null {
  for (const role of ROLES) {
    const byte = delimiters[role];
    if (byte === null) {
      continue;
    }
    const problem = delimiterProblem(byte, role === "terminator");
    if (problem !== null) {
      return { role, reason: `the ${ROLE_NAMES[role]} is ${describeByte(byte)}, but ${problem}` };
    }
    const twin = ROLES.slice(0, ROLES.indexOf(role)).find((other) => delimiters[other] === byte);
    if (twin !== undefined) {
      return {
        role,
        reason: `the ${ROLE_NAMES[twin]} and the ${ROLE_NAMES[role]} are both ${describeByte(byte)}`,
      };
    }
  }
  return null;
}

/** The result of reading ISA: its delimiters, or where and why it cannot be read. */
export type IsaReading =
  | { readonly ok: true; readonly delimiters: Delimiters }
  | {
      readonly ok: false;
      /** The file ends before ISA does. */
      readonly truncated: boolean;
      readonly offset: number;
      /** The element at fault, from 1, or null. */
      readonly element: number | null;
      readonly reason: string;
    };

const OF_ROLE: Readonly<
  Record<(typeof ROLES)[number], { offset: number; element: number | null }>
> = {
  element: { offset: 3, element: null },
  repetition: { offset: ISA_STARTS[ISA_REPETITION - 1] as number, element: ISA_REPETITION },
  component: { offset: ISA_STARTS[ISA_COMPONENT - 1] as number, element: ISA_COMPONENT },
  terminator: { offset: ISA_LENGTH - 1, element: null },
};

const characters = (count: number): string => (count === 1 ? "1 character" : `${count} characters`);

/** "ISA06", as people who read X12 name an element. */
export function elementName(tag: string, element: number): string {
  return `${tag}${String(element).padStart(2, "0")}`;
}

/** Reads the ISA segment that starts at `at`, whose tag the caller has seen. */
export function readIsa(bytes: Uint8Array, at: number): IsaReading {
  const fail = (offset: number, element: number | null, reason: string): IsaReading => ({
    ok: false,
    truncated: false,
    offset,
    element,
    reason,
  });
  const truncated = (element: number | null): IsaReading => ({
    ok: false,
    truncated: true,
    offset: bytes.length,
    element,
    reason: `ISA is always ${ISA_LENGTH} characters long, and the file has ${bytes.length - at} of them`,
  });
  const separator = bytes[at + 3];
  if (separator === undefined) {
    return truncated(null);
  }
  const problem = delimiterProblem(separator, false);
  if (problem !== null) {
    return fail(
      at + 3,
      null,
      `the element separator is ${describeByte(separator)}, but ${problem}`,
    );
  }

  for (let i = 0; i < ISA_FIELDS.length; i++) {
    const { width, name } = ISA_FIELDS[i] as IsaField;
    const start = at + (ISA_STARTS[i] as number);
    const element = i + 1;
    const label = `${elementName("ISA", element)} (${name})`;
    for (let offset = start; offset < start + width; offset++) {
      const byte = bytes[offset];
      if (byte === undefined) {
        return truncated(element);
      }
      if (byte === separator) {
        return fail(
          offset,
          element,
          `${label} has ${characters(offset - start)}, and always takes ${width}: fill it with spaces`,
        );
      }
      if (byte === LF || byte === CR) {
        return fail(offset, element, `there is a line break inside ${label}`);
      }
    }
    // The last element is followed by the terminator, which can be any character: checked below.
    const after = bytes[start + width];
    if (after === undefined) {
      return truncated(element);
    }
    if (element < ISA_FIELDS.length && after !== separator) {
      return fail(
        start + width,
        element,
        `${label} takes ${characters(width)}, and ${describeByte(after)} follows them instead of the element separator ${describeByte(separator)}`,
      );
    }
  }

  const repetition = bytes[at + OF_ROLE.repetition.offset] as number;
  const delimiters: Delimiters = {
    element: separator,
    component: bytes[at + OF_ROLE.component.offset] as number,
    repetition: repetition === 0x20 || isLetterOrDigit(repetition) ? null : repetition,
    terminator: bytes[at + OF_ROLE.terminator.offset] as number,
  };
  const wrong = delimitersProblem(delimiters);
  if (wrong !== null) {
    const { offset, element } = OF_ROLE[wrong.role];
    return fail(at + offset, element, wrong.reason);
  }
  // A reader that goes by the delimiters and not by the widths would cut the segment there, and find other
  // segments in the file than this one does.
  for (let i = 0; i < ISA_FIELDS.length; i++) {
    const { width, name } = ISA_FIELDS[i] as IsaField;
    const element = i + 1;
    if (element === ISA_REPETITION || element === ISA_COMPONENT) {
      continue;
    }
    const start = at + (ISA_STARTS[i] as number);
    for (let offset = start; offset < start + width; offset++) {
      const byte = bytes[offset] as number;
      const role = ROLES.find((one) => delimiters[one] === byte);
      if (role !== undefined) {
        return fail(
          offset,
          element,
          `${elementName("ISA", element)} (${name}) holds ${describeByte(byte)}, which is the ${ROLE_NAMES[role]}`,
        );
      }
    }
  }
  return { ok: true, delimiters };
}
