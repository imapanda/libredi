import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPreviewRunner, type PreviewRequest } from "./preview.ts";

const mapping = { fields: { a: { expression: "1" } } };

/** A worker that keeps what it is asked until the test answers, and says when it is stopped. */
class FakeWorker extends EventTarget {
  static all: FakeWorker[] = [];
  readonly asked: PreviewRequest[] = [];
  stopped = false;
  constructor() {
    super();
    FakeWorker.all.push(this);
  }
  postMessage(request: PreviewRequest) {
    this.asked.push(request);
  }
  terminate() {
    this.stopped = true;
  }
  answer(data: object) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

describe("the workers of the preview", () => {
  beforeEach(() => {
    FakeWorker.all = [];
    vi.stubGlobal("Worker", FakeWorker);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("are two: a lint that never ends stops no preview", async () => {
    const runner = createPreviewRunner();
    const lint = runner.lint(mapping);
    await vi.advanceTimersByTimeAsync(2_000);
    const run = runner.run(mapping, {});
    await vi.advanceTimersByTimeAsync(1_500);
    // Nothing is known of the mapping: not that it has no mistake.
    await expect(lint).resolves.toBeUndefined();
    const [linting, running] = FakeWorker.all;
    expect([linting?.stopped, running?.stopped]).toEqual([true, false]);
    running?.answer({ id: 0, result: { ok: true, output: { a: 1 } } });
    await expect(run).resolves.toEqual({ ok: true, output: { a: 1 } });

    // The next one has a worker of its own again.
    const again = runner.lint(mapping);
    expect(FakeWorker.all).toHaveLength(3);
    FakeWorker.all[2]?.answer({ id: 1, findings: [] });
    await expect(again).resolves.toEqual([]);
  });

  it("answer at once what was asked when the page is left", async () => {
    const runner = createPreviewRunner();
    const answers = Promise.all([runner.run(mapping, {}), runner.lint(mapping)]);
    runner.close();
    await expect(answers).resolves.toEqual([
      { ok: false, error: expect.objectContaining({ code: "TIMEOUT" }) },
      undefined,
    ]);
    expect(FakeWorker.all.every(({ stopped }) => stopped)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
