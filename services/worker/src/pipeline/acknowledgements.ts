import type { InterchangeAcknowledgement, MessageAcknowledgement } from "@libredi/edifact";
import type { StoredMessage } from "./ports.ts";

/*
 * What a CONTRL says, in plain language, and the messages that wait for one, for the alerts of a
 * missing acknowledgement (@libredi/alerts, #281).
 */

/** The syntax error codes (UN/EDIFACT 0085) a CONTRL carries, in plain words. */
const SYNTAX_ERRORS: Readonly<Record<string, string>> = {
  "2": "the syntax level or version is not supported",
  "7": "the interchange recipient is not the actual recipient",
  "12": "a value is not valid",
  "13": "a mandatory segment or data element is missing",
  "14": "the value of an element is not supported in this position",
  "15": "a code is not supported in this position",
  "16": "a segment appears too many times",
  "18": "an unspecified error",
  "21": "a character is not valid in the character set",
  "22": "a service segment is missing or misplaced",
  "23": "the interchange or message reference is not known",
  "26": "a duplicate interchange or message was detected",
  "28": "the control references do not match",
  "29": "the control count does not match what was received",
  "32": "the message or segment is too long",
  "35": "a segment repeats too often",
  "37": "an element repeats too often",
  "39": "a data element is too long",
  "40": "a data element is too short",
};

const words = (code: string | null): string =>
  code === null ? "no reason given" : `${SYNTAX_ERRORS[code] ?? "an error"} (code ${code})`;

function where(report: {
  segment: string | null;
  element: number | null;
  component: number | null;
}) {
  if (report.segment === null) return "";
  const element =
    report.element === null
      ? ""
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
  return `${head}${details === "" ? "" : ` ${details[0]?.toUpperCase()}${details.slice(1)}.`}`.slice(
    0,
    2000,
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
