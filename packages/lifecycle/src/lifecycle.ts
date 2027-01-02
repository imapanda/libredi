/*
 * The lifecycle of a message (docs/architecture.md), as types and as data, with no I/O: the
 * worker and the api use it to decide and to record a change of state, and the console to say
 * what can happen next.
 *
 *   received → parsed → validated → mapped → delivered → acknowledged
 *   received → duplicate
 *   validated → acknowledged    (a CONTRL from a partner, once read: nothing to map or deliver)
 *   received, parsed, validated, mapped, delivered → failed       (delivered: a CONTRL refuses it)
 *   failed → delivered          (a delivery resent by hand from the dead-letter queue succeeds)
 *
 * A replay is not a move: it is a new message, linked to the one it repeats (PR #271).
 *
 * The same states and moves as api.message_states and api.state_moves in the database (PR #237).
 */

/** Each state, and the states it may move to. The single source of the lifecycle. */
export const MOVES = {
  received: ["parsed", "duplicate", "failed"],
  parsed: ["validated", "failed"],
  validated: ["mapped", "failed", "acknowledged"],
  mapped: ["delivered", "failed"],
  delivered: ["acknowledged", "failed"],
  acknowledged: [],
  duplicate: [],
  failed: ["delivered"],
} as const satisfies Record<string, readonly string[]>;

export type State = keyof typeof MOVES;

/** The states `from` may move to. `Next<"acknowledged">` is `never`. */
export type Next<From extends State> = (typeof MOVES)[From][number];

export const STATES = Object.keys(MOVES) as readonly State[];

/** The states nothing follows: the message is done with. */
export const FINAL_STATES: readonly State[] = STATES.filter((state) => MOVES[state].length === 0);

/** Where a validation error is in the file, for the console to point at it (#122). */
export interface ErrorIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly expected: string | null;
  readonly found: string | null;
  readonly tag: string | null;
  readonly element: number | null;
  readonly component: number | null;
  /** Offset in the file of the byte at fault, from 0. */
  readonly offset: number;
}

/** What a move records (reliability: every transition with its time, component and configuration). */
export interface Transition<From extends State = State, To extends State = State> {
  readonly from: From;
  readonly to: To;
  readonly at: Date;
  /** Who moved it: `worker`, `api`, `console`... */
  readonly component: string;
  /** The configuration used: the flow and its mapping versions at that moment, when there is one. */
  readonly configuration?: {
    readonly flowId: string;
    readonly mappingVersionIds: readonly string[];
    /** The engine the mappings ran on, such as `jsonata 2.3.1`: the versions are frozen, it is not. */
    readonly engine?: string;
  };
  /** Why, for a move to `failed`: the error in plain language, with its code. */
  readonly error?: {
    readonly code: string;
    readonly message: string;
    /** For a validation error: the first issues, with their positions (#122). */
    readonly issues?: readonly ErrorIssue[];
    /** How many issues the validation found, of which `issues` holds the first. */
    readonly issueCount?: number;
  };
  /** For a move to `duplicate`: the message this one repeats. */
  readonly duplicateOf?: string;
  /** For a move to `delivered` in shadow mode (#806): the files went to its folder, and to nobody. */
  readonly shadow?: true;
}

/** A move the lifecycle does not have, or one without what it needs. */
export class IllegalTransitionError extends Error {
  override readonly name = "IllegalTransitionError";
  readonly from: string;
  readonly to: string;

  constructor(from: string, to: string, reason?: string) {
    super(
      reason ??
        `a message cannot move from ${from} to ${to}${
          isState(from)
            ? `: from ${from} it can move to ${MOVES[from].join(", ") || "nothing, it is final"}`
            : ""
        }`,
    );
    this.from = from;
    this.to = to;
  }
}

export function isState(value: unknown): value is State {
  return typeof value === "string" && Object.hasOwn(MOVES, value);
}

/** Whether the lifecycle has the move, for values that are not typed (read from a database). */
export function canMove(from: string, to: string): boolean {
  return isState(from) && isState(to) && (MOVES[from] as readonly string[]).includes(to);
}

const COMPONENT = /^[a-z][a-z0-9-]{0,63}$/;

export interface MoveDetails {
  readonly component: string;
  readonly at?: Date;
  readonly configuration?: Transition["configuration"];
  readonly error?: Transition["error"];
  readonly duplicateOf?: string;
  readonly shadow?: boolean;
}

/**
 * Records a move. The types refuse a move the lifecycle does not have (`move("received",
 * "delivered", ...)` does not compile); at run time, for values read from elsewhere, it throws an
 * IllegalTransitionError. A move to `failed` needs its error, a move to `duplicate` its original,
 * and no other move takes either; only a move to `delivered` may say that it was in shadow mode.
 */
export function move<From extends State, To extends Next<From>>(
  from: From,
  to: To,
  details: MoveDetails,
): Transition<From, To> {
  if (!canMove(from, to)) throw new IllegalTransitionError(from, to);
  if (!COMPONENT.test(details.component)) {
    throw new IllegalTransitionError(
      from,
      to,
      `${JSON.stringify(details.component)} is not a component name`,
    );
  }
  if ((to === "failed") !== (details.error !== undefined)) {
    throw new IllegalTransitionError(
      from,
      to,
      "an error goes with a move to failed, and only with it",
    );
  }
  if ((to === "duplicate") !== (details.duplicateOf !== undefined)) {
    throw new IllegalTransitionError(
      from,
      to,
      "the original goes with a move to duplicate, and only with it",
    );
  }
  if (details.shadow === true && to !== "delivered") {
    throw new IllegalTransitionError(from, to, "only a delivery goes to the shadow folder");
  }
  return {
    from,
    to,
    at: details.at ?? new Date(),
    component: details.component,
    ...(details.configuration === undefined ? {} : { configuration: details.configuration }),
    ...(details.error === undefined ? {} : { error: details.error }),
    ...(details.duplicateOf === undefined ? {} : { duplicateOf: details.duplicateOf }),
    ...(details.shadow === true ? { shadow: true } : {}),
  } as Transition<From, To>;
}

/** The state a history ends in, after checking that each move follows the one before. */
export function replay(start: State, history: readonly Pick<Transition, "from" | "to">[]): State {
  let state: State = start;
  for (const [i, step] of history.entries()) {
    if (step.from !== state) {
      throw new IllegalTransitionError(
        step.from,
        step.to,
        `move ${i + 1} starts from ${step.from}, but the message is ${state}`,
      );
    }
    if (!canMove(step.from, step.to)) throw new IllegalTransitionError(step.from, step.to);
    state = step.to;
  }
  return state;
}
