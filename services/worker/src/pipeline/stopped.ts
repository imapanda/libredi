import { canMove, move } from "@libredi/lifecycle";
import type { DeadLetter, SqlClient } from "@libredi/queue";
import type { MessageStore } from "./ports.ts";

/*
 * A job of the pipeline that the queue gives up (a PermanentError, the last attempt, a poison job)
 * would leave its message in the state it had, with no error: the api and the console would show
 * it as still in progress. This handler is the queue's `onDeadLetter` hook for the `messages`
 * queue: it moves the message to `failed`, in the transaction that sends the letter, so that the
 * message says it stopped, shows with what waits for a person, and can be replayed.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const STEPS: Readonly<Record<string, string>> = {
  "message.parse": "reading the file",
  "message.map": "running the mappings",
  "message.render": "writing the ERP files",
  "contrl.receive": "reading the acknowledgement",
};

export interface DeadLetterHandlerOptions {
  readonly store: MessageStore;
  /** The component named in the message's history. Default `worker`. */
  readonly component?: string;
  readonly log?: (entry: Record<string, unknown>) => void;
}

/** The kind of an error from the letter's reason `Name: text`: its name, never its text (ADR 14). */
function errorName(reason: string): string {
  const name = reason.split(":", 1)[0] ?? "";
  return ERROR_NAME.test(name) ? name : "Error";
}

export function createDeadLetterHandler(
  options: DeadLetterHandlerOptions,
): (client: SqlClient, letter: DeadLetter) => Promise<void> {
  const { store, component = "worker", log } = options;
  return async (client, letter) => {
    const job = letter.message;
    if (typeof job !== "object" || job === null) return;
    const { messageId, type } = job as { messageId?: unknown; type?: unknown };
    if (typeof messageId !== "string" || !UUID.test(messageId) || typeof type !== "string") return;
    try {
      await stop(client, letter, messageId, type);
    } catch (error) {
      // The queue rolls this back and dead-letters the job all the same: the message would stay
      // as it was, with no error, as before #439. Say so, with the kind of the error only.
      log?.({
        level: "error",
        msg: "message processing stopped, but the message could not be failed",
        messageId,
        jobType: type,
        errorName: error instanceof Error && ERROR_NAME.test(error.name) ? error.name : "Error",
      });
      throw error;
    }
  };

  async function stop(client: SqlClient, letter: DeadLetter, messageId: string, type: string) {
    const message = await store.get(client, messageId);
    // Final states, a message already failed or a duplicate: nothing to fail.
    if (message === undefined || !canMove(message.state, "failed")) return;
    const step = STEPS[type] ?? `the step ${type}`;
    const text =
      `Processing stopped while ${step} after ${letter.attempts} attempt(s): ` +
      `${letter.reason.slice(0, 300)}. Once the cause is fixed, replay the message.`;
    const transition = move(message.state as "received", "failed", {
      component,
      error: { code: "PROCESSING_STOPPED", message: text.slice(0, 2000) },
    });
    // False when another attempt moved the message meanwhile: then it is not ours to fail.
    if (!(await store.record(client, messageId, transition))) return;
    // Written once the move is recorded, before the transaction of the letter commits: in the rare
    // case where it then rolls back (the lease was lost), the line names a message that another
    // worker goes on with.
    log?.({
      level: "error",
      msg: "message processing stopped",
      messageId,
      jobType: type,
      attempts: letter.attempts,
      errorName: errorName(letter.reason),
    });
  }
}
