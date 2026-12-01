import { describe, expect, it } from "vitest";
import { currentContext, formatTraceparent, parseTraceparent } from "./context.ts";
import { Registry } from "./metrics.ts";
import { memoryExporter } from "./testing.ts";
import { Tracer } from "./tracing.ts";

const PARENT = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  sampled: true,
};

describe("Tracer.startSpan", () => {
  it("starts a trace of its own without a parent, and continues one that is given", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter });
    const root = tracer.startSpan("root");
    const child = tracer.startSpan("child", { parent: root.context });
    const remote = tracer.startSpan("remote", { parent: PARENT });
    for (const span of [child, remote, root]) span.end();
    await tracer.flush();
    const [first, second, third] = exporter.spans;
    expect(first?.name).toBe("child");
    expect(first?.traceId).toBe(root.context.traceId);
    expect(first?.parentSpanId).toBe(root.context.spanId);
    expect(second?.traceId).toBe(PARENT.traceId);
    expect(second?.parentSpanId).toBe(PARENT.spanId);
    expect(third?.parentSpanId).toBeUndefined();
    expect(new Set([root.context.spanId, child.context.spanId, remote.context.spanId]).size).toBe(
      3,
    );
  });

  it("takes the message ids of its parent, unless it is given others", () => {
    const tracer = new Tracer();
    const parent = tracer.startSpan("p", { messageId: "m-1", correlationId: "c-1" });
    expect(tracer.startSpan("a", { parent: parent.context }).context).toMatchObject({
      messageId: "m-1",
      correlationId: "c-1",
    });
    expect(
      tracer.startSpan("b", { parent: parent.context, messageId: "m-2" }).context,
    ).toMatchObject({
      messageId: "m-2",
      correlationId: "c-1",
    });
    expect(tracer.startSpan("c", { parent: PARENT }).context).not.toHaveProperty("messageId");
  });

  it("gives an id that a traceparent header can carry on", () => {
    const span = new Tracer().startSpan("s");
    expect(parseTraceparent(formatTraceparent(span.context))).toEqual({
      traceId: span.context.traceId,
      spanId: span.context.spanId,
      sampled: true,
    });
  });

  it("records the kind, the attributes, the status and the time of a span", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter });
    const before = BigInt(Date.now()) * 1_000_000n;
    const span = tracer.startSpan("work", { kind: "client", attributes: { a: 1 } });
    span.setAttribute("b", "two");
    span.setError(new Error("it broke"));
    span.end();
    span.setAttribute("late", true);
    span.end();
    await tracer.flush();
    expect(exporter.spans).toHaveLength(1);
    const [data] = exporter.spans;
    expect(data).toMatchObject({
      name: "work",
      kind: "client",
      attributes: { a: 1, b: "two" },
      status: "error",
      statusMessage: "Error",
    });
    expect(data?.startNs).toBeGreaterThanOrEqual(before);
    expect(data?.endNs).toBeGreaterThanOrEqual(data?.startNs ?? 0n);
  });
});

describe("sampling", () => {
  it("keeps the share of new traces that the ratio says, and the flag of a trace that was started elsewhere", async () => {
    const exporter = memoryExporter();
    const draws = [0.1, 0.9, 0.4, 0.5];
    const tracer = new Tracer({ exporter, sampleRatio: 0.5, random: () => draws.shift() ?? 1 });
    const outcomes = [0, 1, 2, 3].map(() => tracer.startSpan("t").context.sampled);
    expect(outcomes).toEqual([true, false, true, false]);
    tracer.startSpan("kept", { parent: PARENT }).end();
    tracer.startSpan("dropped", { parent: { ...PARENT, sampled: false } }).end();
    await tracer.flush();
    expect(exporter.spans.map((span) => span.name)).toEqual(["kept"]);
  });

  it("gives an unsampled span a context all the same, for the logs and the calls to others", () => {
    const span = new Tracer({ exporter: memoryExporter(), sampleRatio: 0 }).startSpan("x");
    expect(span.context.sampled).toBe(false);
    expect(span.context.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("keeps no span without an exporter", async () => {
    const tracer = new Tracer();
    tracer.startSpan("x").end();
    await tracer.flush();
    expect(tracer.stats).toEqual({ exported: 0, dropped: 0, failures: 0 });
  });
});

describe("Tracer.withSpan", () => {
  it("runs the work with the span as the current context, and ends it", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter });
    let inside: string | undefined;
    let nested: string | undefined;
    const result = await tracer.withSpan("outer", {}, async (span) => {
      inside = currentContext()?.spanId;
      expect(inside).toBe(span.context.spanId);
      await tracer.withSpan("inner", {}, async () => {
        nested = currentContext()?.spanId;
      });
      return 42;
    });
    expect(result).toBe(42);
    expect(currentContext()).toBeUndefined();
    await tracer.flush();
    const [inner, outer] = exporter.spans;
    expect(inner?.name).toBe("inner");
    expect(inner?.spanId).toBe(nested);
    expect(inner?.parentSpanId).toBe(inside);
    expect(outer?.status).toBe("unset");
  });

  it("fails the span when the work throws, and lets the error through", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter });
    await expect(
      tracer.withSpan("bad", {}, () => {
        throw new RangeError("out of range");
      }),
    ).rejects.toThrow("out of range");
    await tracer.flush();
    expect(exporter.spans[0]).toMatchObject({ status: "error", statusMessage: "RangeError" });
  });
});

describe("what a failed span says of its error", () => {
  it("is its kind, never its text, which can quote a file of a partner and leaves for the collector", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter });
    const quoted = Object.assign(new Error("price 12.50 for GLN 3012345678908 is not allowed"), {
      code: "EXPRESSION_FAILED",
    });
    const span = tracer.startSpan("a");
    span.setError(quoted);
    span.end();
    const other = tracer.startSpan("b");
    other.setError("a thrown string with 12.50 in it");
    other.end();
    const http = tracer.startSpan("c");
    http.setError(undefined, "HTTP 503");
    http.end();
    await tracer.flush();
    expect(exporter.spans.map((data) => data.statusMessage)).toEqual([
      "Error EXPRESSION_FAILED",
      "non-error",
      "HTTP 503",
    ]);
    expect(JSON.stringify(exporter.spans.map((data) => data.statusMessage))).not.toContain("12.50");
  });
});

describe("exporting", () => {
  it("sends at once the spans that fill a batch, and the others after the delay or on flush", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter, batchSize: 3, delayMs: 20 });
    for (let i = 0; i < 7; i += 1) tracer.startSpan(`s${i}`).end();
    await tracer.flush();
    expect(exporter.spans).toHaveLength(7);
    expect(exporter.batches).toEqual([3, 3, 1]);
    tracer.startSpan("late").end();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(exporter.spans.at(-1)?.name).toBe("late");
  });

  it("does not hold the process up for the spans it has not sent", () => {
    // The timer is unref'd: a process whose work is done exits, and `shutdown` sends what is left.
    const tracer = new Tracer({ exporter: memoryExporter(), delayMs: 60_000 });
    tracer.startSpan("x").end();
    expect(tracer.stats.exported).toBe(0);
  });

  it("drops the oldest spans when its queue is full, and counts them", async () => {
    const exporter = memoryExporter();
    const registry = new Registry();
    const tracer = new Tracer({ exporter, maxQueue: 3, batchSize: 100, delayMs: 60_000, registry });
    for (let i = 0; i < 5; i += 1) tracer.startSpan(`s${i}`).end();
    await tracer.flush();
    expect(exporter.spans.map((span) => span.name)).toEqual(["s2", "s3", "s4"]);
    expect(tracer.stats).toEqual({ exported: 3, dropped: 2, failures: 0 });
    expect(registry.render()).toContain("tracing_spans_dropped_total 2\n");
    expect(registry.render()).toContain("tracing_spans_exported_total 3\n");
  });

  it("loses the spans, not the service, when the collector is down, and recovers", async () => {
    const exporter = memoryExporter();
    const tracer = new Tracer({ exporter });
    exporter.fail = true;
    tracer.startSpan("lost").end();
    await expect(tracer.flush()).resolves.toBeUndefined();
    expect(tracer.stats).toEqual({ exported: 0, dropped: 1, failures: 1 });
    exporter.fail = false;
    tracer.startSpan("kept").end();
    await tracer.flush();
    expect(exporter.spans.map((span) => span.name)).toEqual(["kept"]);
  });

  it("sends what waits and closes the exporter on shutdown", async () => {
    const exporter = memoryExporter();
    let closed = false;
    const tracer = new Tracer({
      exporter: {
        export: (spans) => exporter.export(spans),
        shutdown: async () => {
          closed = true;
        },
      },
      delayMs: 60_000,
    });
    tracer.startSpan("last").end();
    await tracer.shutdown();
    expect(exporter.spans.map((span) => span.name)).toEqual(["last"]);
    expect(closed).toBe(true);
  });
});
