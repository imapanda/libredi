import type { Components } from "@libredi/contracts/api";
import type { FileCheck, FileIssue } from "../errors/check.ts";
import { versionLabels } from "./versions.ts";

type Message = Components["schemas"]["Message"];
type History = Components["schemas"]["MessageHistory"];
type State = Message["state"];

/** The documents, and the files of the outputs, the api lists of a message at most (HISTORY_LIMITS). */
export const MOST_LISTED = 1_000;

/** One line of what happened to a message, in the order it happened. */
export type TimelineEvent =
  | { readonly kind: "received"; readonly at: string; readonly duplicate: boolean }
  | {
      readonly kind: "move";
      readonly at: string;
      readonly from: State;
      readonly to: State;
      readonly component: string;
      readonly mappingVersions: readonly string[];
      readonly error: { readonly code: string; readonly message: string } | null;
      /** Delivered in shadow mode: to its folder, and to nobody. */
      readonly shadow: boolean;
    }
  | {
      readonly kind: "output";
      readonly at: string;
      readonly version: number;
      readonly files: readonly string[];
    }
  | { readonly kind: "delivered"; readonly at: string; readonly file: string }
  | { readonly kind: "replayed"; readonly at: string; readonly id: string; readonly state: State };

/** Longer than a run takes to record its moves once its output is stored. */
const SAME_RUN_MS = 60_000;

/** For events at the same instant: the order in which they follow one another. */
const ORDER: Record<TimelineEvent["kind"], number> = {
  received: 0,
  move: 1,
  output: 2,
  delivered: 3,
  replayed: 4,
};

/**
 * Every event of a message, oldest first: its reception, each move between states, each output
 * written and each file delivered, and each replay of it. Moves keep the order the database gave
 * them in, even at the same instant. The worker stores an output, then records the moves that led
 * to it: an output comes after the move to `mapped` that follows it at once.
 */
export function timelineOf(message: Message, history: History): TimelineEvent[] {
  const events: TimelineEvent[] = [
    { kind: "received", at: message.receivedAt, duplicate: message.state === "duplicate" },
    ...history.transitions.map(
      (transition): TimelineEvent => ({
        kind: "move",
        at: transition.at,
        from: transition.from,
        to: transition.to,
        component: transition.component,
        mappingVersions: versionLabels(transition.mappings, transition.mappingVersions),
        error: transition.error,
        shadow: transition.shadow === true,
      }),
    ),
    ...history.outputs.flatMap((output): TimelineEvent[] => [
      {
        kind: "output",
        at: output.createdAt,
        version: output.version,
        files: output.files.map((file) => file.fileName),
      },
      ...output.files.flatMap((file): TimelineEvent[] =>
        file.deliveredAt === null
          ? []
          : [{ kind: "delivered", at: file.deliveredAt, file: file.fileName }],
      ),
    ]),
    ...history.replays.map(
      (replay): TimelineEvent => ({
        kind: "replayed",
        at: replay.receivedAt,
        id: replay.id,
        state: replay.state,
      }),
    ),
  ];
  const mapped = history.transitions
    .filter(({ to }) => to === "mapped")
    .map(({ at }) => Date.parse(at));
  const placeOf = (event: TimelineEvent): number => {
    const time = Date.parse(event.at);
    if (event.kind !== "output") return time;
    return mapped.find((at) => at >= time && at - time < SAME_RUN_MS) ?? time;
  };
  // A stable sort: the moves of one instant stay in the order of the database.
  return events
    .map((event, index) => ({ event, index, time: placeOf(event) }))
    .sort(
      (a, b) => a.time - b.time || ORDER[a.event.kind] - ORDER[b.event.kind] || a.index - b.index,
    )
    .map(({ event }) => event);
}

/**
 * The problems the worker found in the file, as the error panel shows them: the first ones, with
 * their positions, and how many there were. Undefined when the error has no position to show.
 */
export function workerCheck(error: History["error"]): FileCheck | undefined {
  if (error === null || error.issues.length === 0) return undefined;
  const issues: FileIssue[] = error.issues.map((issue) => ({
    ...issue,
    // The worker records the codes of @libredi/edifact's catalogue: the panel explains them.
    code: issue.code as FileIssue["code"],
  }));
  const warnings = issues.filter((issue) => issue.severity === "warning").length;
  const errors = issues.length - warnings;
  const count = Math.max(error.issueCount ?? issues.length, issues.length);
  return {
    ok: true,
    issues,
    issueCount: count,
    // The worker counts the errors it found; the warnings are only those it kept.
    errorCount: Math.max(count - warnings, errors),
    warningCount: warnings,
    complete: true,
  };
}
