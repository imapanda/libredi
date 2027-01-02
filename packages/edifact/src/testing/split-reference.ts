import { type CharacterSet, decodeText, TokenKind } from "../index.ts";
import type { Separators } from "../separators.ts";
import { referenceTokenize } from "./reference.ts";

/*
 * A second, plain version of splitMessages for the property tests, written from the README and
 * not from src/split.ts: it takes the tokens of the reference tokenizer (which is not the real
 * one either), and the character rules are one function per set. Offsets of invalid UTF-8 are not
 * modelled (null): only that, and where in the segment, a value is wrong.
 */

export interface RefIssue {
  readonly code:
    | "INVALID_CHARACTER"
    | "CHARACTER_OUTSIDE_UNOA"
    | "UNSUPPORTED_CHARSET"
    | "WRONG_ENCODING"
    | "SUSPECT_ENCODING"
    | "UNNEEDED_RELEASE_CHARACTER";
  /** Null when the model does not say (UNOW). */
  readonly offset: number | null;
  readonly line: number;
  readonly column: number;
  readonly position: {
    readonly segment: number;
    readonly tag: string;
    readonly element: number;
    readonly component: number;
  };
}

export interface RefFacts {
  readonly index: number;
  characterSet: string | null;
  syntaxIdentifier: string | null;
  syntaxVersion: string | null;
  una: string | null;
  unb: [number, number] | null;
}

export interface RefSlice {
  readonly start: number;
  readonly end: number;
  readonly segmentCount: number;
  readonly closed: boolean;
  readonly ung: [number, number] | null;
  readonly facts: RefFacts;
}

export interface RefSplit {
  readonly slices: RefSlice[];
  readonly issues: RefIssue[];
  /** All the issues, including the ones past `maxIssues`. */
  readonly issueCount: number;
  readonly failed: boolean;
}

const SETS = "ABCDEFGHIJKLW".split("").map((letter) => `UNO${letter}`);
const LATIN = ["UNOC", "UNOK", "UNOL"];
const LEVEL_A = " .,-()/=!\"%&*;<>'+:?";

function text(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/** Up to 32 bytes, a printable ASCII byte as itself and any other as "?", "..." after a cut. */
function iso646(bytes: Uint8Array, start: number, end: number): string {
  let shown = "";
  for (let i = start; i < Math.min(end, start + 32); i++) {
    const byte = bytes[i] as number;
    shown += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : "?";
  }
  return end - start > 32 ? `${shown}...` : shown;
}

function allowedByte(set: string, byte: number, separators: Separators): boolean {
  if (set === "UNOB") {
    return byte >= 0x20 && byte <= 0x7e;
  }
  if (set !== "UNOA") {
    const char = decodeText(Uint8Array.of(byte), 0, 1, set as CharacterSet);
    return (byte >= 0x20 && byte <= 0x7e) || (byte >= 0xa0 && char !== "\ufffd");
  }
  const service = [
    separators.component,
    separators.element,
    separators.decimalMark,
    separators.release,
    separators.repetition,
    separators.terminator,
  ];
  return (
    LEVEL_A.includes(String.fromCharCode(byte)) ||
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    service.includes(byte)
  );
}

const STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** True when the bytes are not well-formed UTF-8, or hold a control character. */
function badUtf8(bytes: Uint8Array, start: number, end: number): boolean {
  let decoded: string;
  try {
    decoded = STRICT.decode(bytes.subarray(start, end));
  } catch {
    return true;
  }
  return [...decoded].some((char) => {
    const code = char.codePointAt(0) as number;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

/** The warnings about a value without an invalid character, in the order of the file. */
function suspects(
  bytes: Uint8Array,
  token: { start: number; end: number; kind: number },
  set: string,
  separators: Separators,
  suspected: boolean,
  contradicted: boolean,
): { code: RefIssue["code"]; at: number }[] {
  const value = text(bytes, token.start, token.end);
  const found: { code: RefIssue["code"]; at: number }[] = [];
  if (token.kind === TokenKind.EscapedText) {
    const { component, element, decimalMark, release, repetition, terminator } = separators;
    const known = [component, element, decimalMark, release, repetition, terminator]
      .filter((byte) => byte !== null)
      .map((byte) => String.fromCharCode(byte))
      .concat([..."?+:'*.,"]);
    for (let i = 0; i < value.length; i++) {
      if (value.charCodeAt(i) === release) {
        i++;
        if (!known.includes(value[i] as string)) {
          found.push({ code: "UNNEEDED_RELEASE_CHARACTER", at: token.start + i - 1 });
          break;
        }
      }
    }
  }
  const outside = value.search(/[\x80-\xff]/);
  if (contradicted && /^UNO[C-L]$/.test(set) && outside >= 0) {
    found.push({ code: "WRONG_ENCODING", at: token.start + outside });
  } else if (!suspected && LATIN.includes(set)) {
    const pairs = /^([^\x80-\xff]|\xc2[\xa0-\xbf]|\xc3[\xa0-\xbf])*$/.test(value);
    const letter = value.search(/\xc2[\xa1-\xbf]|\xc3[\xa0-\xbf]/);
    if (pairs && letter >= 0) {
      found.push({ code: "SUSPECT_ENCODING", at: token.start + letter });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

const WARNINGS: readonly string[] = [
  "CHARACTER_OUTSIDE_UNOA",
  "SUSPECT_ENCODING",
  "UNNEEDED_RELEASE_CHARACTER",
];

/** The errors, then the warnings as far as there is room for them, in the order of the file. */
function firstOf(issues: readonly RefIssue[], most: number): RefIssue[] {
  const isWarning = ({ code }: RefIssue) => WARNINGS.includes(code);
  const errors = issues.filter((issue) => !isWarning(issue)).slice(0, most);
  const kept = new Set([...errors, ...issues.filter(isWarning).slice(0, most - errors.length)]);
  return issues.filter((issue) => kept.has(issue));
}

function lineColumn(bytes: Uint8Array, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < offset; i++) {
    if (bytes[i] === 0x0a || (bytes[i] === 0x0d && bytes[i + 1] !== 0x0a)) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: offset - lineStart + 1 };
}

export function referenceSplit(bytes: Uint8Array, check = true, maxIssues = 100): RefSplit {
  const { tokens, separatorsOfToken, error } = referenceTokenize(bytes);
  const slices: RefSlice[] = [];
  const issues: RefIssue[] = [];
  let interchanges = 0;
  let facts: RefFacts | null = null;
  let used = false;
  let ung: [number, number] | null = null;
  let segment = 0;
  let element = 0;
  let component = 0;
  let repetitions = 0;
  let tag = "";
  let segmentStart = 0;
  let open: { start: number; end: number; segments: number } | null = null;

  /** The interchanges that come after a byte order mark, until one value has shown what it says. */
  const marked = new Set<number>();
  /** The interchanges of which it was said that they have more than UNOA. */
  const outsideIn = new Set<number>();
  const newFacts = (una: string | null, start: number): RefFacts => {
    const before = Array.from(bytes.subarray(Math.max(0, start - 3), start));
    if (before.join() === "239,187,191") {
      marked.add(interchanges);
    }
    return {
      index: interchanges++,
      characterSet: null,
      syntaxIdentifier: null,
      syntaxVersion: null,
      una,
      unb: null,
    };
  };
  const finish = (closed: boolean): void => {
    if (open !== null && facts !== null) {
      slices.push({
        start: open.start,
        end: open.end,
        segmentCount: open.segments,
        closed,
        ung,
        facts,
      });
    }
    open = null;
  };
  let issueCount = 0;
  let suspectedIn = -1;
  const report = (code: RefIssue["code"], offset: number | null, at: number): void => {
    issueCount++;
    const { line, column } = lineColumn(bytes, at);
    issues.push({ code, offset, line, column, position: { segment, tag, element, component } });
  };

  tokens.forEach((token, i) => {
    const separators = separatorsOfToken[i] as Separators;
    switch (token.kind) {
      case TokenKind.ServiceStringAdvice:
        finish(false);
        facts = newFacts(text(bytes, token.start + 3, token.end), token.start);
        used = false;
        segment = 0;
        ung = null;
        break;
      case TokenKind.SegmentTag: {
        tag = text(bytes, token.start, token.end);
        if (facts === null) {
          facts = newFacts(null, token.start);
        } else if (tag === "UNB" && used) {
          finish(false);
          facts = newFacts(null, token.start);
          segment = 0;
          ung = null;
        }
        if (tag === "UNH") {
          finish(false);
          open = { start: token.start, end: token.start, segments: 0 };
        } else if (open !== null && ["UNG", "UNE", "UNZ"].includes(tag)) {
          finish(false);
        }
        used = true;
        segmentStart = token.start;
        segment++;
        element = 0;
        component = 0;
        repetitions = 0;
        break;
      }
      case TokenKind.ElementSeparator:
        element++;
        component = 1;
        repetitions = 0;
        break;
      case TokenKind.ComponentSeparator:
        component++;
        break;
      case TokenKind.RepetitionSeparator:
        component = 1;
        repetitions++;
        break;
      case TokenKind.Text:
      case TokenKind.EscapedText: {
        const current = facts as RefFacts;
        if (tag === "UNB" && element === 1 && component <= 2 && repetitions === 0) {
          if (component === 1) {
            current.syntaxIdentifier = iso646(bytes, token.start, token.end);
            const name = text(bytes, token.start, token.end);
            current.characterSet =
              token.end - token.start === 4 && SETS.includes(name) ? name : null;
            if (current.characterSet === null) {
              report("UNSUPPORTED_CHARSET", token.start, token.start);
            }
          } else {
            current.syntaxVersion = iso646(bytes, token.start, token.end);
          }
          break;
        }
        if (tag === "UNB" && element === 1 && component === 4 && repetitions === 0) {
          const code = text(bytes, token.start, token.end);
          const set = current.characterSet;
          const fits =
            code === "1" || code === "2" || (code === "7" && /^UNO[ABW]$/.test(set ?? ""));
          if (set !== null && !fits) {
            current.characterSet = null;
            report("UNSUPPORTED_CHARSET", token.start, token.start);
          }
        }
        if (check && current.characterSet !== null) {
          const set = current.characterSet;
          if (set === "UNOW" && badUtf8(bytes, token.start, token.end)) {
            report("INVALID_CHARACTER", null, token.start);
            break;
          }
          const value = Array.from(bytes.subarray(token.start, token.end));
          const not = (byte: number) => set !== "UNOW" && !allowedByte(set, byte, separators);
          const outside = value.findIndex(not);
          // In UNOA, what UNOB has can be read.
          const bad = value.findIndex(
            (byte) => not(byte) && !(set === "UNOA" && allowedByte("UNOB", byte, separators)),
          );
          if (bad >= 0) {
            report("INVALID_CHARACTER", token.start + bad, token.start + bad);
            break;
          }
          const suspected = suspectedIn === current.index;
          const contradicted = marked.has(current.index);
          const found = suspects(bytes, token, set, separators, suspected, contradicted);
          if (outside >= 0 && !outsideIn.has(current.index)) {
            outsideIn.add(current.index);
            found.push({ code: "CHARACTER_OUTSIDE_UNOA", at: token.start + outside });
            found.sort((a, b) => a.at - b.at);
          }
          for (const { code, at } of found) {
            report(code, at, at);
            if (code === "SUSPECT_ENCODING") {
              suspectedIn = current.index;
            } else if (code === "WRONG_ENCODING") {
              suspectedIn = current.index;
              marked.delete(current.index);
            }
          }
        }
        break;
      }
      case TokenKind.SegmentTerminator: {
        const current = facts as RefFacts;
        if (open !== null) {
          open.segments++;
          open.end = token.end;
          if (tag === "UNT") {
            finish(true);
          }
        }
        if (tag === "UNB") {
          current.unb ??= [segmentStart, token.end];
        } else if (tag === "UNG") {
          ung = [segmentStart, token.end];
        } else if (tag === "UNE") {
          ung = null;
        } else if (tag === "UNZ") {
          facts = null;
          ung = null;
          segment = 0;
        }
        break;
      }
    }
  });
  if (error === null) {
    finish(false);
  }
  return { slices, issues: firstOf(issues, maxIssues), issueCount, failed: error !== null };
}
