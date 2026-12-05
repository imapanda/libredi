import { describe, expect, it } from "vitest";
import { move, type Next } from "./lifecycle.ts";

/*
 * Moves the lifecycle does not have do not compile. `pnpm typecheck` checks this file: each
 * @ts-expect-error must be an error, or the check fails. The function is never called.
 */
function moves(): void {
  move("received", "parsed", { component: "worker" });
  move("delivered", "failed", { component: "worker", error: { code: "C", message: "refused" } });
  move("failed", "delivered", { component: "worker" });
  // @ts-expect-error a replay is a new message, not a move back to received
  move("failed", "received", { component: "api" });
  // @ts-expect-error received cannot move to delivered
  move("received", "delivered", { component: "worker" });
  // @ts-expect-error a final state has no move
  move("acknowledged", "received", { component: "worker" });
  // @ts-expect-error duplicate is final too
  move("duplicate", "parsed", { component: "worker" });
  // @ts-expect-error not a state
  move("archived", "received", { component: "worker" });
  const none: Next<"acknowledged">[] = [];
  // @ts-expect-error nothing follows acknowledged
  none.push("received");
}

describe("the types of the lifecycle", () => {
  it("are checked by the compiler (see this file)", () => {
    expect(typeof moves).toBe("function");
  });
});
