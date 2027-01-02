import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canMove,
  FINAL_STATES,
  IllegalTransitionError,
  MOVES,
  move,
  replay,
  STATES,
  type State,
} from "./lifecycle.ts";

// Written out on their own, from docs/architecture.md and api.state_moves (PR #237), so that a
// change of MOVES has to be made twice, on purpose.
const LEGAL = [
  "received>parsed",
  "received>duplicate",
  "received>failed",
  "parsed>validated",
  "parsed>failed",
  "validated>mapped",
  "validated>failed",
  "validated>acknowledged",
  "mapped>delivered",
  "mapped>failed",
  "delivered>acknowledged",
  "delivered>failed",
  "failed>delivered",
];

const details = (to: State) => ({
  component: "worker",
  ...(to === "failed" ? { error: { code: "UNT_COUNT_MISMATCH", message: "UNT says 13" } } : {}),
  ...(to === "duplicate" ? { duplicateOf: "0190c2a4-7b2e-7c3d-8e4f-000000000001" } : {}),
});

describe("the lifecycle", () => {
  it("has exactly the moves of the architecture, for every pair of states", () => {
    for (const from of STATES) {
      for (const to of STATES) {
        expect(canMove(from, to), `${from} > ${to}`).toBe(LEGAL.includes(`${from}>${to}`));
      }
    }
    expect(STATES).toHaveLength(8);
    expect(FINAL_STATES).toEqual(["acknowledged", "duplicate"]);
  });

  it("refuses a move it does not have at run time, with what can come next", () => {
    expect(() =>
      move("received" as State as "received", "delivered" as "parsed", details("parsed")),
    ).toThrow(new IllegalTransitionError("received", "delivered"));
    expect(() =>
      move("received" as State as "received", "delivered" as "parsed", details("parsed")),
    ).toThrow(
      "a message cannot move from received to delivered: from received it can move to parsed, duplicate, failed",
    );
    expect(canMove("acknowledged", "received")).toBe(false);
    expect(canMove("unknown", "received")).toBe(false);
    expect(canMove("received", "__proto__")).toBe(false);
  });

  it("records the time, the component and the configuration of a move", () => {
    const at = new Date("2030-10-15T08:30:00Z");
    const configuration = { flowId: "12", mappingVersionIds: ["4", "7"] };
    expect(move("mapped", "delivered", { component: "worker", at, configuration })).toEqual({
      from: "mapped",
      to: "delivered",
      at,
      component: "worker",
      configuration,
    });
  });

  it("keeps the positions of the validation issues in the error of a move to failed", () => {
    const issues = [
      {
        code: "UNT_COUNT_MISMATCH",
        severity: "error" as const,
        message: "The count is wrong.",
        expected: "12",
        found: "11",
        tag: "UNT",
        element: 1,
        component: null,
        offset: 412,
      },
    ];
    const error = {
      code: "UNT_COUNT_MISMATCH",
      message: "The count is wrong.",
      issues,
      issueCount: 3,
    };
    expect(move("parsed", "failed", { component: "worker", error }).error).toEqual(error);
  });

  it("says that a delivery went to the shadow folder, and only a delivery (#806)", () => {
    const shadow = { component: "worker", shadow: true };
    expect(move("mapped", "delivered", shadow).shadow).toBe(true);
    expect(move("mapped", "delivered", { component: "worker", shadow: false })).not.toHaveProperty(
      "shadow",
    );
    expect(() => move("parsed", "validated", shadow)).toThrow("only a delivery");
  });

  it("needs an error to fail, an original to be a duplicate, and neither otherwise", () => {
    expect(() => move("parsed", "failed", { component: "worker" })).toThrow(
      "an error goes with a move to failed",
    );
    expect(() =>
      move("parsed", "validated", { component: "worker", error: { code: "X", message: "x" } }),
    ).toThrow("an error goes with a move to failed");
    expect(() => move("received", "duplicate", { component: "api" })).toThrow(
      "the original goes with a move to duplicate",
    );
    expect(() => move("received", "parsed", { component: "Worker!" })).toThrow(
      "is not a component name",
    );
  });

  it("replays a history, and refuses one that skips or breaks a move", () => {
    expect(
      replay("received", [
        { from: "received", to: "parsed" },
        { from: "parsed", to: "validated" },
      ]),
    ).toBe("validated");
    expect(() => replay("received", [{ from: "parsed", to: "validated" }])).toThrow(
      "move 1 starts from parsed, but the message is received",
    );
    expect(() => replay("received", [{ from: "received", to: "acknowledged" }])).toThrow(
      IllegalTransitionError,
    );
  });

  // Any walk along legal moves is accepted move by move and replays to where it ends; from any
  // state a final state is reachable, and a final state has no move.
  it("accepts every walk along its moves, and has no dead end", () => {
    const walk = fc.array(fc.nat(), { maxLength: 40 }).map((choices) => {
      const steps: { from: State; to: State }[] = [];
      let state: State = "received";
      for (const choice of choices) {
        const next = MOVES[state] as readonly State[];
        if (next.length === 0) break;
        const to = next[choice % next.length] as State;
        steps.push({ from: state, to });
        state = to;
      }
      return { steps, end: state };
    });
    fc.assert(
      fc.property(walk, ({ steps, end }) => {
        for (const step of steps) {
          const done = move(step.from as "received", step.to as "parsed", details(step.to));
          expect(done.to).toBe(step.to);
        }
        expect(replay("received", steps)).toBe(end);
      }),
    );
    for (const state of STATES) {
      const seen = new Set<State>([state]);
      const queue: State[] = [state];
      while (queue.length > 0) {
        for (const next of MOVES[queue.shift() as State] as readonly State[]) {
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect(
        FINAL_STATES.some((final) => seen.has(final)),
        state,
      ).toBe(true);
    }
  });
});
