import { describe, expect, it } from "vitest";
import { createMemoryQueue } from "./memory-queue.ts";
import { queueContract } from "./queue.contract.ts";
import { fakeClock } from "./testing.ts";

queueContract("the memory queue", async () => {
  const clock = fakeClock();
  return { queue: createMemoryQueue({ now: clock.now }), advance: clock.advance };
});

describe("the memory queue", () => {
  it("keeps what it gave up on, with the reason and the number of attempts", async () => {
    const clock = fakeClock();
    const queue = createMemoryQueue({ now: clock.now });
    await queue.send("q", { type: "message.parse" });
    const [first] = await queue.claim("q", { limit: 1, leaseMs: 100 });
    await clock.advance(101);
    const [second] = await queue.claim("q", { limit: 1, leaseMs: 100 });
    expect(first).toBeDefined();
    expect(second?.attempt).toBe(2);
    if (second === undefined) return;
    await queue.deadLetter(second, "bad segment");
    expect(queue.deadLetters("q")).toEqual([
      { id: second.id, message: { type: "message.parse" }, reason: "bad segment", attempts: 2 },
    ]);
    expect(queue.deadLetters("other")).toEqual([]);
  });

  it("uses the real clock unless it is given one", async () => {
    const queue = createMemoryQueue();
    await queue.send("q", "now");
    expect(await queue.claim("q", { limit: 1, leaseMs: 1000 })).toHaveLength(1);
  });
});
