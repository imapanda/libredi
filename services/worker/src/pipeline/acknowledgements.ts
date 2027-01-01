import {
  type InterchangeAcknowledgement,
  type MessageAcknowledgement,
  syntaxErrorWords,
} from "@libredi/edifact";
import type { StoredMessage } from "./ports.ts";

/*
 * What a CONTRL says, in plain language, and the messages that wait for one, for the alerts of a
 * missing acknowledgement (@libredi/alerts, #281).
 */

/**
 * What a partner's file says, as the database can hold it and the console show it: PostgreSQL takes
 * U+0000 in no text, and the other control characters have no place in a sentence.
 */
export const printable = (text: string): string =>
  Array.from(text.toWellFormed(), (char) => {
    const code = char.codePointAt(0) as number;
    return code < 0x20 || (code >= 0x7f && code < 0xa0) ? "?" : char;
  }).join("");

/** A syntax error code in plain words, as @libredi/edifact writes and reads them, one table. */
const words = syntaxErrorWords;

function where(report: {
  segment: string | null;
  element: number | null;
  component: number | null;
}) {
  if (report.segment === null) return "";
  // In Libredi's numbering (readContrl takes the CONTRL's one off): 0 is the tag itself.
  const element =
    report.element === null
      ? ""
      : report.element === 0
        ? ", its tag"
        : `, element ${report.element}${report.component === null ? "" : `.${report.component}`}`;
  return ` in ${report.segment}${element}`;
}

function messageReason(message: MessageAcknowledgement): string {
  const segments = message.segmentErrors
    .map(
      (error) =>
        `segment ${error.position ?? "?"}: ${words(error.code ?? error.elements[0]?.code ?? null)}`,
    )
    .join("; ");
  return `message ${message.reference}: ${words(message.code)}${where(message)}${segments === "" ? "" : ` (${segments})`}`;
}

/** Why a partner refused an interchange, in a sentence, from its CONTRL. */
export function refusal(acknowledgement: InterchangeAcknowledgement): string {
  const rejected = acknowledgement.messages.filter((message) => message.status === "rejected");
  const head =
    acknowledgement.status === "rejected"
      ? `The partner rejected interchange ${acknowledgement.reference}: ${words(acknowledgement.code)}${where(acknowledgement)}.`
      : `The partner rejected ${rejected.length} message${rejected.length === 1 ? "" : "s"} of interchange ${acknowledgement.reference}.`;
  const details = rejected.map(messageReason).join("; ");
  return printable(
    `${head}${details === "" ? "" : ` ${details[0]?.toUpperCase()}${details.slice(1)}.`}`.slice(
      0,
      2000,
    ),
  );
}

/**
 * The delivered messages as @libredi/alerts reads them (`MessageSnapshot`): the rule
 * `missing-acknowledgement` alerts on those delivered longer than the delay of the environment.
 */
export function acknowledgementSnapshots(messages: readonly StoredMessage[]) {
  return messages
    .filter((message) => message.state === "delivered" && message.since !== undefined)
    .map((message) => ({
      id: message.id,
      environment: message.environment,
      state: message.state,
      since: message.since as Date,
      ...(message.partner === undefined ? {} : { partner: message.partner }),
      ...(message.sent === undefined ? {} : { reference: message.sent.reference }),
    }));
}
