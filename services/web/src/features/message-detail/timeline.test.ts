import type { Components } from "@libredi/contracts/api";
import { describe, expect, it } from "vitest";
import { MOST_NODES, treeOf } from "./JsonTree.tsx";
import { timelineOf, workerCheck } from "./timeline.ts";

type History = Components["schemas"]["MessageHistory"];
type Message = Components["schemas"]["Message"];

const message: Message = {
  id: "01900000-0000-7000-8000-000000000001",
  environment: "test",
  direction: "inbound",
  partnerId: null,
  endpointId: null,
  fileSha256: "0".repeat(64),
  fileName: "orders.edi",
  size: 10,
  state: "delivered",
  duplicateOf: null,
  replayOf: null,
  receivedAt: "2030-10-15T08:00:00.000Z",
  error: null,
};

const empty: History = {
  error: null,
  transitions: [],
  transitionsTruncated: false,
  documents: [],
  outputs: [],
  replays: [],
  processedWith: null,
  replayedWith: null,
  acknowledgements: { requested: null, awaitedSince: null, count: 0, items: [] },
};

const move = (from: Message["state"], to: Message["state"], at: string) => ({
  from,
  to,
  at,
  component: "worker",
  flowId: "7",
  mappingVersions: [],
  mappings: [],
  error: null,
});

describe("the timeline of a message", () => {
  it("puts an output after the moves that led to it, which the worker records just after it", () => {
    const at = (ms: number) => new Date(Date.parse("2030-10-15T08:00:00.000Z") + ms).toISOString();
    const output = (version: number, ms: number) => ({
      version,
      createdAt: at(ms),
      mappings: [],
      files: [],
    });
    const events = timelineOf(message, {
      ...empty,
      transitions: [
        move("received", "parsed", at(100)),
        move("parsed", "validated", at(110)),
        move("validated", "mapped", at(120)),
      ],
      // The second has no move after it: it stays where it is.
      outputs: [output(1, 90), output(2, 500)],
    });
    expect(
      events.map((event) =>
        event.kind === "move" ? event.to : event.kind === "output" ? event.version : event.kind,
      ),
    ).toEqual(["received", "parsed", "validated", "mapped", 1, 2]);
  });

  it("puts the reception, the moves, the outputs, the deliveries and the replays in the order they happened", () => {
    const events = timelineOf(message, {
      ...empty,
      // The moves of one instant, in the order of the database.
      transitions: [
        move("received", "parsed", "2030-10-15T08:00:01.000Z"),
        move("parsed", "validated", "2030-10-15T08:00:01.000Z"),
        move("validated", "mapped", "2030-10-15T08:00:02.000Z"),
        move("mapped", "delivered", "2030-10-15T08:00:05.000Z"),
      ],
      outputs: [
        {
          version: 1,
          createdAt: "2030-10-15T08:00:02.000Z",
          mappings: [],
          files: [
            {
              fileName: "orders.csv",
              sha256: "1".repeat(64),
              size: 3,
              deliveredAt: "2030-10-15T08:00:05.000Z",
              receipt: null,
            },
            {
              fileName: "lines.csv",
              sha256: "2".repeat(64),
              size: 3,
              deliveredAt: null,
              receipt: null,
            },
          ],
        },
      ],
      replays: [
        {
          id: "01900000-0000-7000-8000-000000000009",
          state: "received",
          receivedAt: "2030-10-16T09:00:00.000Z",
        },
      ],
    });
    expect(events.map((event) => [event.kind, event.at.slice(11, 19)])).toEqual([
      ["received", "08:00:00"],
      ["move", "08:00:01"],
      ["move", "08:00:01"],
      ["move", "08:00:02"],
      ["output", "08:00:02"],
      ["move", "08:00:05"],
      ["delivered", "08:00:05"],
      ["replayed", "09:00:00"],
    ]);
    expect(events[1]).toMatchObject({ from: "received", to: "parsed" });
    expect(events[2]).toMatchObject({ from: "parsed", to: "validated" });
    expect(events[4]).toMatchObject({ files: ["orders.csv", "lines.csv"] });
  });

  it("says a duplicate was not processed", () => {
    expect(timelineOf({ ...message, state: "duplicate" }, empty)).toEqual([
      { kind: "received", at: message.receivedAt, duplicate: true },
    ]);
  });
});

describe("the problems the worker found", () => {
  const issue = {
    code: "UNT_COUNT_MISMATCH",
    severity: "error" as const,
    message: "UNT says 3 segments; the message has 4.",
    expected: "3",
    found: "4",
    tag: "UNT",
    element: 1,
    component: null,
    offset: 90,
  };

  it("are shown as a check of the file, with every problem counted", () => {
    expect(
      workerCheck({ code: "UNT_COUNT_MISMATCH", message: "…", issues: [issue], issueCount: 12 }),
    ).toEqual({
      ok: true,
      issues: [issue],
      issueCount: 12,
      errorCount: 12,
      warningCount: 0,
      complete: true,
    });
  });

  it("count the issues kept when the worker did not count them", () => {
    expect(
      workerCheck({ code: "X", message: "…", issues: [issue, issue], issueCount: null }),
    ).toMatchObject({ ok: true, issueCount: 2, errorCount: 2 });
  });

  it("are none for an error without a position, or no error", () => {
    expect(workerCheck(null)).toBeUndefined();
    expect(
      workerCheck({ code: "DELIVERY_FAILED", message: "…", issues: [], issueCount: null }),
    ).toBeUndefined();
  });
});

describe("a JSON document as a tree", () => {
  it("keeps the order of the keys and numbers the items of an array from 1", () => {
    expect(treeOf({ b: 1, a: [true, null], c: { d: "x" } })).toEqual({
      nodes: [
        { key: "b", kind: "value", text: "1" },
        {
          key: "a",
          kind: "array",
          count: 2,
          children: [
            { key: "1", kind: "value", text: "true" },
            { key: "2", kind: "value", text: "null" },
          ],
        },
        {
          key: "c",
          kind: "object",
          count: 1,
          children: [{ key: "d", kind: "value", text: '"x"' }],
        },
      ],
      truncated: false,
    });
  });

  it("shows a value alone without a key", () => {
    expect(treeOf("text")).toEqual({
      nodes: [{ key: "", kind: "value", text: '"text"' }],
      truncated: false,
    });
  });

  it("stops at its limit, and says so", () => {
    const large = { items: Array.from({ length: MOST_NODES * 2 }, (_, i) => i) };
    const { nodes, truncated } = treeOf(large);
    expect(truncated).toBe(true);
    const [items] = nodes;
    expect(items?.kind === "array" && items.children.length).toBe(MOST_NODES - 1);
    expect(items?.kind === "array" && items.count).toBe(MOST_NODES * 2);
    expect(treeOf({ a: 1, b: 2 }, 2).truncated).toBe(false);
    expect(treeOf({ a: 1, b: 2, c: 3 }, 2).truncated).toBe(true);
  });
});
