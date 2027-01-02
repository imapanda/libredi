import { describe, expect, it } from "vitest";
import { IntakeService, ReplayRefused } from "./intake.ts";
import { MemoryProcessingQueue } from "./ports.ts";
import { MemoryMessageRepository, type StoredMessage } from "./repository.ts";

/*
 * The Idempotency-Key of a replay belongs to the message replayed (#786): used for another one, it
 * must not answer with the first one's replay, or the person would believe the second sent again.
 */

const message = (id: string): StoredMessage => ({
  id,
  environment: "test",
  direction: "inbound",
  partnerId: "partner-1",
  endpointId: "endpoint-1",
  fileSha256: "a".repeat(64),
  fileName: "orders.edi",
  size: 120,
  state: "failed",
  duplicateOf: null,
  replayOf: null,
  receivedAt: new Date("2030-10-15T08:00:00Z"),
});

describe("the key of a replay", () => {
  it("finds the replay of its own message, is refused for another, and is free in another environment", async () => {
    const messages = new MemoryMessageRepository();
    const [original, other] = [
      "01900000-0000-7000-8000-000000000001",
      "01900000-0000-7000-8000-000000000002",
    ] as const;
    await messages.insert(message(original));
    await messages.insert(message(other));
    const replay = "01900000-0000-7000-8000-000000000003";
    await messages.insert(
      { ...message(replay), state: "received", replayOf: original },
      "replay-1",
    );
    const intake = new IntakeService({ messages, queue: new MemoryProcessingQueue() });
    expect((await intake.earlierReplay("test", original, "replay-1"))?.id).toBe(replay);
    await expect(intake.earlierReplay("test", other, "replay-1")).rejects.toBeInstanceOf(
      ReplayRefused,
    );
    expect(await intake.earlierReplay("production", original, "replay-1")).toBeUndefined();
    expect(await intake.earlierReplay("test", original, undefined)).toBeUndefined();
  });
});
