# @libredi/lifecycle

The lifecycle of a message ([architecture](../../docs/architecture.md#message-lifecycle)), as
TypeScript types and as data, with no I/O. The worker and the api use it to decide and record a
change of state; the console uses it to say what can happen next.

```ts
import { canMove, move, MOVES } from "@libredi/lifecycle";

const transition = move("mapped", "delivered", { component: "worker", configuration });
// { from: "mapped", to: "delivered", at, component: "worker", configuration }

move("received", "delivered", { component: "worker" }); // does not compile
canMove(row.state, "parsed"); // for a state read from the database, checked at run time
```

| From | To |
| --- | --- |
| `received` | `parsed`, `duplicate`, `failed` |
| `parsed` | `validated`, `failed` |
| `validated` | `mapped`, `failed`, `acknowledged` (a partner's CONTRL, once read: nothing to map or deliver) |
| `mapped` | `delivered`, `failed` |
| `delivered` | `acknowledged`, `failed` (the partner refuses the interchange in a CONTRL) |
| `failed` | `delivered` (a delivery resent by hand from the dead-letter queue succeeds after all) |
| `acknowledged`, `duplicate` | nothing: final |

A replay is not a move: it is a new message, linked to the one it repeats (`replay_of`, PR #271).

- **`MOVES` is the single source**: the `State` and `Next<From>` types derive from it, so
  `move(from, to)` only compiles for a move the lifecycle has, when `from` is known at compile
  time. A state read from elsewhere is a `string`: `move` checks it again at run time and throws an
  `IllegalTransitionError` that says what can come next.
- **A transition records** its time, the component that made it and the configuration used (the
  flow and its mapping versions), as reliability rule 1 asks; a move to `failed` needs its error,
  a move to `duplicate` the message it repeats, and no other move takes either.
- **`replay(start, history)`** checks a stored history move by move and gives the state it ends in.
- The states and moves are those of `api.message_states` and `api.state_moves` in the data model
  (PR #237), which enforces the same lifecycle in the database.

`pnpm --filter @libredi/lifecycle test` checks every pair of states against the moves written out
on their own, the details each move needs, random walks along the moves (fast-check) and that every
state can reach a final one; `pnpm --filter @libredi/lifecycle typecheck` checks that the moves the
lifecycle does not have do not compile (`src/lifecycle.types.test.ts`).
