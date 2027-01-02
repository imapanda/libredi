import {
  type GroupAcknowledgement,
  type InterchangeAcknowledgement,
  type MessageAcknowledgement,
  syntaxErrorWords,
} from "@libredi/edifact";
import type { StoredMessage } from "./ports.ts";

/*
 * What a CONTRL says, in plain language, and the messages that wait for one, for the alerts of a
 * missing acknowledgement (@libredi/alerts, #281).
 */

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

/** A group that is rejected takes all of its messages with it, and the CONTRL does not name them. */
const groupReason = (group: GroupAcknowledgement): string =>
  `group ${group.reference}: ${words(group.code)}${where(group)}`;

const counted = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Why a partner refused an interchange, in a sentence, from its CONTRL. */
export function refusal(acknowledgement: InterchangeAcknowledgement): string {
  const groups = acknowledgement.groups.filter((group) => group.status === "rejected");
  const rejected = acknowledgement.messages.filter((message) => message.status === "rejected");
  const what = [
    ...(groups.length > 0 ? [counted(groups.length, "group")] : []),
    ...(rejected.length > 0 || groups.length === 0 ? [counted(rejected.length, "message")] : []),
  ].join(" and ");
  const head =
    acknowledgement.status === "rejected"
      ? `The partner rejected interchange ${acknowledgement.reference}: ${words(acknowledgement.code)}${where(acknowledgement)}.`
      : `The partner rejected ${what} of interchange ${acknowledgement.reference}.`;
  const details = [...groups.map(groupReason), ...rejected.map(messageReason)].join("; ");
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
