import type { DeadLetter, SqlClient } from "@libredi/queue";
import { describe, expect, it } from "vitest";
import { MemoryMessageStore } from "./memory.ts";
import type { StoredMessage } from "./ports.ts";
import { createDeadLetterHandler } from "./stopped.ts";

const ID = "0190c2a4-7b2e-7c3d-8e4f-000000000001";
const client = {} as SqlClient;

const message = (state: StoredMessage["state"]): StoredMessage => ({
  id: ID,
  environment: "test",
  flowId: "orders-to-csv",
  state,
  fileSha256: "a".repeat(64),
});

const letter = (type: string, reason: string, attempts = 5, id: unknown = ID): DeadLetter => ({
  id: "7",
  message: { type, version: 1, messageId: id, environment: "test", payload: {} },
  reason,
  attempts,
});

function setup(state: StoredMessage["state"]) {
  const store = new MemoryMessageStore();
  store.add(message(state));
  const logs: Record<string, unknown>[] = [];
  const handle = createDeadLetterHandler({ store, log: (entry) => logs.push(entry) });
  const last = () => store.transitions.get(ID)?.at(-1);
  return { store, logs, handle, last };
}

describe("the hook of a dead-lettered pipeline job", () => {
  it("fails a validated message whose mapping job was given up, with a sentence for a person", async () => {
    const { store, handle, last } = setup("validated");
    await handle(client, letter("message.map", "TypeError: fetch failed"));
    expect(store.messages.get(ID)?.state).toBe("failed");
    expect(last()).toMatchObject({
      from: "validated",
      to: "failed",
      component: "worker",
      error: {
        code: "PROCESSING_STOPPED",
        message:
          "Processing stopped while running the mappings after 5 attempt(s): TypeError: fetch failed. " +
          "Once the cause is fixed, replay the message.",
      },
    });
  });

  it("fails a message from the states its job's step starts from, and names the step", async () => {
    const { store, handle, last } = setup("received");
    await handle(client, letter("message.parse", "PermanentError: no flow", 1));
    expect(store.messages.get(ID)?.state).toBe("failed");
    expect(last()?.error?.message).toContain("while reading the file after 1 attempt(s)");
    for (const [type, state, step] of [
      ["message.parse", "parsed", "reading the file"],
      ["message.render", "mapped", "writing the ERP files"],
      ["contrl.receive", "received", "reading the acknowledgement"],
    ] as const) {
      const again = setup(state);
      await again.handle(client, letter(type, "Error: x"));
      expect(again.last()?.error?.message).toContain(`while ${step} after`);
    }
  });

  it("leaves a message past its job's step as it is, delivered ones included, and says so", async () => {
    // A stray or duplicate job of a message another attempt took further: failing it would have
    // a send-back deliver its file twice.
    for (const [type, state] of [
      ["message.map", "mapped"],
      ["message.map", "delivered"],
      ["message.parse", "validated"],
      ["message.render", "delivered"],
      ["message.render", "acknowledged"],
      ["contrl.receive", "acknowledged"],
      ["message.map", "failed"],
      ["message.map", "duplicate"],
      ["message.other", "received"],
    ] as const) {
      const { store, handle, logs } = setup(state);
      await handle(client, letter(type, "TypeError: fetch failed"));
      expect(store.transitions.get(ID), `${type} on ${state}`).toEqual([]);
      expect(store.messages.get(ID)?.state).toBe(state);
      expect(logs).toEqual([
        {
          level: "warn",
          msg: "a job given up for a message past its step: the message is left as it is",
          messageId: ID,
          jobType: type,
          state,
          errorName: "TypeError",
        },
      ]);
    }
  });

  it("says when a job given up names no message, and touches nothing", async () => {
    const { store, handle, logs } = setup("validated");
    const unknown = "0190c2a4-7b2e-7c3d-8e4f-0000000000ff";
    await handle(client, letter("message.map", "Error: x", 5, unknown));
    expect(logs.at(-1)).toMatchObject({ level: "warn", messageId: unknown });
    logs.length = 0;
    await handle(client, letter("message.map", "Error: x", 5, "not a uuid"));
    await handle(client, letter("message.map", "Error: x", 5, null));
    for (const message of [null, "text", 3, { type: "message.map" }, { messageId: ID }]) {
      await handle(client, { id: "1", message, reason: "Error: x", attempts: 1 });
    }
    expect(store.transitions.get(ID)).toEqual([]);
    expect(logs).toHaveLength(7);
    for (const entry of logs) {
      expect(entry).toMatchObject({ level: "error", msg: "a job given up names no message" });
    }
    expect(logs[0]).toMatchObject({ jobType: "message.map", attempts: 5, errorName: "Error" });
    // A letter that is not a job names no type.
    expect(logs[3]).not.toHaveProperty("jobType");
  });

  it("does nothing when another attempt moved the message meanwhile", async () => {
    const { store, logs } = setup("validated");
    const racing = createDeadLetterHandler({
      store: {
        get: (c: SqlClient, id: string) => store.get(c, id),
        record: async () => false,
      } as never,
      log: (entry) => logs.push(entry),
    });
    await racing(client, letter("message.map", "Error: x"));
    expect(logs).toEqual([]);
  });

  it("logs one error entry that carries the kind of the error and none of its text", async () => {
    const { handle, logs } = setup("validated");
    await handle(client, letter("message.map", "TypeError: fetch failed"));
    expect(logs).toEqual([
      {
        level: "error",
        msg: "message processing stopped",
        messageId: ID,
        jobType: "message.map",
        attempts: 5,
        errorName: "TypeError",
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain("fetch failed");
    const odd = setup("received");
    await odd.handle(client, letter("message.parse", "no colon here, a sentence from a partner"));
    expect(odd.logs[0]?.["errorName"]).toBe("Error");
  });

  it("keeps the message under 2000 characters whatever the reason", async () => {
    const { handle, last } = setup("validated");
    await handle(client, letter("message.map", `Error: ${"x".repeat(5000)}`));
    const text = last()?.error?.message ?? "";
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain("Once the cause is fixed, replay the message.");
  });

  it("says so when the message cannot be failed, and lets the queue roll it back", async () => {
    const { store, logs } = setup("validated");
    store.record = async () => {
      throw Object.assign(new Error("permission denied for function try_transition"), {
        name: "DatabaseError",
      });
    };
    const handle = createDeadLetterHandler({ store, log: (entry) => logs.push(entry) });
    await expect(handle(client, letter("message.map", "TypeError: fetch failed"))).rejects.toThrow(
      /permission denied/,
    );
    expect(logs).toEqual([
      {
        level: "error",
        msg: "message processing stopped, but the message could not be failed",
        messageId: ID,
        jobType: "message.map",
        errorName: "DatabaseError",
      },
    ]);
  });
});
