import type { Components } from "@libredi/contracts/api";
import { ENVIRONMENTS, type EnvironmentKey } from "./EnvironmentSelect.tsx";
import { localDay, localMidnight } from "./local-midnight.ts";

/*
 * What an address says after its `?`: the environment and the filters of a list, so that a list can
 * be reloaded, kept, sent to a colleague, and found again on the way back from a message. Every
 * value is text, as the api takes it: the router's own format would write a partner's id as "17".
 */

export type MessageState = Components["schemas"]["Message"]["state"];
export const MESSAGE_STATES = [
  "received",
  "duplicate",
  "parsed",
  "validated",
  "mapped",
  "delivered",
  "acknowledged",
  "failed",
] as const satisfies readonly MessageState[];

export interface EnvironmentSearch {
  readonly environment?: EnvironmentKey;
}

export interface MessagesSearch extends EnvironmentSearch {
  readonly state?: MessageState;
  /** The id of a partner of the environment. */
  readonly partner?: string;
  /** Days, YYYY-MM-DD, of the time zone of the browser. */
  readonly from?: string;
  readonly to?: string;
  /** Part of a file name or of a message id. */
  readonly q?: string;
}

export const parseSearch = (text: string): Record<string, string> =>
  Object.fromEntries(new URLSearchParams(text));

export function stringifySearch(search: Record<string, unknown>): string {
  const given = Object.entries(search).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "",
  );
  return given.length === 0 ? "" : `?${new URLSearchParams(given)}`;
}

const oneOf = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  values.find((candidate) => candidate === value);
const text = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && pattern.test(value) ? value : undefined;
/** A day that exists: the browser would read 31 February as one of March. */
const day = (value: unknown): string | undefined => {
  const given = text(value, /^\d{4}-\d{2}-\d{2}$/);
  return given !== undefined && localDay(localMidnight(given)) === given ? given : undefined;
};
/** Without the names that have no value: an address says only what was chosen. */
const given = <T extends object>(search: T) =>
  Object.fromEntries(Object.entries(search).filter(([, value]) => value !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

/** The environment of an address; anything else it says is ignored. */
export const environmentSearch = (search: Record<string, unknown>): EnvironmentSearch =>
  given({ environment: oneOf(ENVIRONMENTS, search["environment"]) });

/** The filters of an address of the messages; what is not one is ignored, never an error. */
export const messagesSearch = (search: Record<string, unknown>): MessagesSearch =>
  given({
    environment: oneOf(ENVIRONMENTS, search["environment"]),
    state: oneOf(MESSAGE_STATES, search["state"]),
    partner: text(search["partner"], /^[\w-]{1,64}$/),
    from: day(search["from"]),
    to: day(search["to"]),
    q: text(search["q"], /^.{1,200}$/s),
  });

let last: MessagesSearch = {};
/** The filters of the list last shown, for the way back from a message. */
export const lastMessagesSearch = (): MessagesSearch => last;
export const rememberMessagesSearch = (search: MessagesSearch): void => {
  last = search;
};
