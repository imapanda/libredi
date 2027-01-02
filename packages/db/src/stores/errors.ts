import type { TransitionRecord } from "./messages.ts";

/*
 * The error of a failed message, as the database takes it. What an error says often quotes a file,
 * which may hold anything. jsonb refuses the character U+0000 and half of a surrogate pair, and
 * api.messages.error and api.transitions.detail hold 16384 bytes each: an error past one of these
 * could not be recorded, its step would be undone and tried again for 50 minutes, and the message
 * would end with another reason. So every error is made recordable here, in one place, whoever
 * wrote it.
 */

/** In JSON.stringify's bytes. jsonb writes a space after each comma and colon: the rest is room. */
const MOST_BYTES = 12_000;
const MOST_MESSAGE = 2000;
const MOST_TEXT = 300;

type TransitionError = NonNullable<TransitionRecord["error"]>;

const encoder = new TextEncoder();
const bytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;

/**
 * At most `most` characters of a text, well formed, its control characters but the tab and the line
 * break written as U+FFFD, the character for what cannot be shown.
 */
export function recordable(text: string, most: number): string {
  let cut = text;
  if (text.length > most) {
    // Not in the middle of a pair.
    const end = (text.codePointAt(most - 2) ?? 0) > 0xffff ? most - 2 : most - 1;
    cut = `${text.slice(0, end)}…`;
  }
  return cut.replaceAll(/(?![\t\n])\p{Cc}/gu, "�").toWellFormed();
}

/** The error as it is recorded: its first issues, as many as fit. */
export function recordableError(error: TransitionError): TransitionError {
  const short = (text: string | null) => (text === null ? null : recordable(text, MOST_TEXT));
  const head = {
    code: recordable(error.code, 64),
    message: recordable(error.message, MOST_MESSAGE),
    ...(error.issueCount === undefined ? {} : { issueCount: error.issueCount }),
  };
  if (error.issues === undefined) return head;
  let room = MOST_BYTES - bytesOf(head);
  const issues: NonNullable<TransitionError["issues"]>[number][] = [];
  for (const issue of error.issues) {
    const kept = {
      ...issue,
      message: recordable(issue.message, MOST_TEXT),
      expected: short(issue.expected),
      found: short(issue.found),
      tag: short(issue.tag),
    };
    room -= bytesOf(kept) + 1;
    if (room < 0) break;
    issues.push(kept);
  }
  return { ...head, issues };
}
