import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { previewRequestOf } from "./preview.ts";

// The worker module, loaded in this test's window: its message handler is the one of the worker.
const runInPlace = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true as const, output: {}, problems: [] })),
);
vi.mock("./preview.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./preview.ts")>()),
  runInPlace,
}));

const mapping = { fields: { a: { expression: "1" } } };
const own = window.location.origin;

describe("the messages the preview worker takes", () => {
  it("are a run with an id, a mapping and an input, from the page that created the worker", () => {
    const run = { type: "run", id: 1, mapping, input: {} };
    expect(previewRequestOf({ origin: "", data: run }, own)).toEqual(run);
    expect(previewRequestOf({ origin: own, data: run }, own)).toEqual(run);
    expect(
      previewRequestOf({ origin: "https://elsewhere.example", data: run }, own),
    ).toBeUndefined();
    for (const data of [
      null,
      "run",
      [run],
      { ...run, type: "eval" },
      { ...run, id: "1" },
      { ...run, id: 1.5 },
      { ...run, mapping: "fields" },
      { ...run, mapping: { fields: [] } },
      { type: "run", id: 1, mapping },
    ]) {
      expect(previewRequestOf({ origin: "", data }, own), JSON.stringify(data)).toBeUndefined();
    }
  });

  describe("in the worker", () => {
    const posted = vi.fn();
    beforeAll(async () => {
      vi.spyOn(window, "postMessage").mockImplementation(posted);
      await import("./preview.worker.ts");
    });
    afterAll(() => vi.restoreAllMocks());

    it("evaluates nothing for a malformed message or one from another origin", async () => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "run", id: 1 } }));
      window.dispatchEvent(new MessageEvent("message", { data: "$eval('1')" }));
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://elsewhere.example",
          data: { type: "run", id: 2, mapping, input: {} },
        }),
      );
      await Promise.resolve();
      expect(runInPlace).not.toHaveBeenCalled();
      expect(posted).not.toHaveBeenCalled();
    });

    it("runs a well-formed request and answers with its id", async () => {
      window.dispatchEvent(
        new MessageEvent("message", { data: { type: "run", id: 3, mapping, input: { n: 1 } } }),
      );
      await vi.waitFor(() => expect(posted).toHaveBeenCalled());
      expect(runInPlace).toHaveBeenCalledWith(mapping, { n: 1 });
      expect(posted.mock.calls[0]?.[0]).toMatchObject({ id: 3 });
    });
  });
});
