import { describe, expect, it } from "vitest";
import {
  idsStartingWith,
  MemoryMessageRepository,
  type StoredMessage,
  timeOfId,
} from "./repository.ts";
import { uuidv7 } from "./uuid.ts";

/*
 * The list of the messages in memory, which the tests of the routes and of the console's fakes use:
 * the same order, cursor and search as the one on PostgreSQL (storage/postgres.test.ts has the same
 * cases).
 */

const ID = "01a2b3c4-d5e6-7f01-8234-56789abcdef0";

describe("idsStartingWith", () => {
  it.each([
    ["01a2b3c4", "01a2b3c4-0000-0000-0000-000000000000", "01a2b3c4-ffff-ffff-ffff-ffffffffffff"],
    [
      "01A2B3C4-d5e",
      "01a2b3c4-d5e0-0000-0000-000000000000",
      "01a2b3c4-d5ef-ffff-ffff-ffffffffffff",
    ],
    [ID, ID, ID],
  ])("gives the ids that start with %s", (text, first, last) => {
    expect(idsStartingWith(text)).toEqual({ first, last });
  });

  it.each([
    ["a part shorter than the first group", "01a2b3c"],
    ["the end of an id", "56789abcdef0"],
    ["a dash out of place", "01a2b3-c4"],
    ["what is not hexadecimal", "orders_1.edi"],
    ["more than an id", `${ID}0`],
  ])("gives none for %s", (_, text) => {
    expect(idsStartingWith(text)).toBeUndefined();
  });
});

describe("timeOfId", () => {
  it("reads the time of a UUID of version 7, and of no other", () => {
    const at = Date.parse("2030-10-15T08:00:00.123Z");
    expect(timeOfId(uuidv7(at))).toEqual(new Date(at));
    expect(timeOfId("11111111-1111-4111-8111-111111111111")).toBeUndefined();
  });
});

describe("MemoryMessageRepository.list", () => {
  const at = (minute: number) => new Date(Date.parse("2031-01-01T00:00:00Z") + minute * 60_000);

  async function setup() {
    const messages = new MemoryMessageRepository();
    const recorded: StoredMessage[] = [5, 1, 4, 4, 2].map((minute, n) => ({
      id: uuidv7(Date.parse("2031-06-01T00:00:00Z") + n),
      environment: "test",
      direction: "inbound",
      partnerId: null,
      endpointId: null,
      fileSha256: String(n).repeat(64),
      fileName: `late-${minute}-${n}.edi`,
      size: 1,
      state: "received",
      duplicateOf: null,
      replayOf: null,
      receivedAt: at(minute),
    }));
    for (const message of recorded) await messages.insert(message);
    const list = async (before?: string) =>
      (await messages.list({ environment: "test", limit: 10, before })).map((m) => m.fileName);
    return { messages, recorded, list };
  }

  it("is in the order of reception, then of the ids, and goes on after any message", async () => {
    const { messages, list } = await setup();
    const all = ["late-5-0.edi", "late-4-3.edi", "late-4-2.edi", "late-2-4.edi", "late-1-1.edi"];
    expect(await list()).toEqual(all);
    const items = await messages.list({ environment: "test", limit: 10 });
    for (const [index, item] of items.entries()) {
      expect(await list(item.id)).toEqual(all.slice(index + 1));
    }
  });

  it("goes on from the time in the id of a message that is gone, or from the newest", async () => {
    const { list } = await setup();
    expect(await list(uuidv7(at(3).getTime()))).toEqual(["late-2-4.edi", "late-1-1.edi"]);
    expect(await list("11111111-1111-4111-8111-111111111111")).toHaveLength(5);
  });

  it("finds a part of a file name, or the start of an id", async () => {
    const { messages, recorded } = await setup();
    const named = async (text: string) =>
      (await messages.list({ environment: "test", limit: 10, text })).map((m) => m.id);
    expect(await named("LATE-4")).toHaveLength(2);
    const id = recorded[1]?.id as string;
    expect(await named(id)).toEqual([id]);
    expect(await named(id.slice(20))).toEqual([]);
  });
});
