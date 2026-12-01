import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  currentContext,
  formatTraceparent,
  isSafeId,
  newSpanId,
  newTraceId,
  parseBaggage,
  parseTraceparent,
  propagationHeaders,
  remoteContextOf,
  runWithContext,
  type TraceContext,
  traceFields,
} from "./context.ts";

// The example of the W3C Trace Context specification.
const TRACEPARENT = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
const context: TraceContext = {
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  sampled: true,
};

describe("parseTraceparent", () => {
  it("reads the example of the specification", () => {
    expect(parseTraceparent(TRACEPARENT)).toEqual({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      sampled: true,
    });
  });

  it("reads the sampled flag, whatever the other flags are", () => {
    expect(
      parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00")?.sampled,
    ).toBe(false);
    expect(
      parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-03")?.sampled,
    ).toBe(true);
    expect(
      parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-02")?.sampled,
    ).toBe(false);
  });

  it.each([
    ["nothing", undefined],
    ["empty", ""],
    ["version ff", "ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"],
    ["an all-zero trace id", "00-00000000000000000000000000000000-b7ad6b7169203331-01"],
    ["an all-zero span id", "00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01"],
    ["upper-case digits", "00-0AF7651916CD43DD8448EB211C80319C-b7ad6b7169203331-01"],
    ["a short trace id", "00-0af7651916cd43dd8448eb211c8031-b7ad6b7169203331-01"],
    ["a long span id", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b71692033312-01"],
    ["a missing field", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331"],
    ["extra fields in version 00", `${TRACEPARENT}-extra`],
    ["a word", "traceparent"],
    ["a non-hex digit", "00-0af7651916cd43dd8448eb211c80319g-b7ad6b7169203331-01"],
  ])("refuses %s, which starts a trace of its own", (_name, header) => {
    expect(parseTraceparent(header)).toBeUndefined();
  });

  it("accepts the extra fields that a later version may add, and trims the header", () => {
    expect(
      parseTraceparent(
        "01-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01-what-the-future-holds",
      )?.traceId,
    ).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(parseTraceparent(`  ${TRACEPARENT} `)?.spanId).toBe("b7ad6b7169203331");
  });

  it("reads back what it formats, for any ids", () => {
    const id = (length: number) =>
      fc.stringMatching(new RegExp(`^[0-9a-f]{${length}}$`)).filter((value) => !/^0+$/.test(value));
    fc.assert(
      fc.property(id(32), id(16), fc.boolean(), (traceId, spanId, sampled) => {
        const header = formatTraceparent({ traceId, spanId, sampled });
        expect(header).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
        expect(parseTraceparent(header)).toEqual({ traceId, spanId, sampled });
      }),
    );
  });
});

describe("ids", () => {
  it("makes trace and span ids of the right size, and not all zeros", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(newTraceId()).toMatch(/^[0-9a-f]{32}$/);
      expect(newSpanId()).toMatch(/^[0-9a-f]{16}$/);
      expect(newTraceId()).not.toMatch(/^0+$/);
    }
    expect(new Set(Array.from({ length: 100 }, newTraceId)).size).toBe(100);
  });

  it("takes as a message id a UUID or a short token, never free text", () => {
    expect(isSafeId("0b6c9f8e-6d5c-4d8e-9a53-7f1c2e1a4b11")).toBe(true);
    expect(isSafeId("msg_1:a.b-c")).toBe(true);
    for (const bad of [
      "",
      "a b",
      "a\nb",
      'a"b',
      "a,b",
      "x".repeat(129),
      42,
      undefined,
      null,
      "é",
    ]) {
      expect(isSafeId(bad), String(bad)).toBe(false);
    }
  });
});

describe("parseBaggage", () => {
  it("reads the message and the correlation ids, and ignores the rest", () => {
    expect(
      parseBaggage(
        "userId=alice, libredi.message_id=11111111-2222-3333-4444-555555555555;prop=1,libredi.correlation_id=c-1,other=x",
      ),
    ).toEqual({ messageId: "11111111-2222-3333-4444-555555555555", correlationId: "c-1" });
  });

  it("decodes percent-encoding, and refuses what is not a safe id once decoded", () => {
    expect(parseBaggage("libredi.message_id=a%3Ab")).toEqual({ messageId: "a:b" });
    expect(parseBaggage("libredi.message_id=a%0Ab")).toEqual({});
    expect(parseBaggage("libredi.message_id=%E0%A4%A")).toEqual({});
    expect(parseBaggage('libredi.message_id="quoted"')).toEqual({});
  });

  it("copes with a header that is empty, absent or broken", () => {
    expect(parseBaggage(undefined)).toEqual({});
    expect(parseBaggage("")).toEqual({});
    expect(parseBaggage(",,=,=x,novalue,libredi.message_id")).toEqual({});
  });

  it("does not let one id stand for the other", () => {
    expect(parseBaggage("libredi.message_id_x=1,xlibredi.correlation_id=2")).toEqual({});
  });
});

describe("the current context", () => {
  it("is the one the work runs with, across awaits, timers and promises, and only there", async () => {
    expect(currentContext()).toBeUndefined();
    const seen: (TraceContext | undefined)[] = [];
    await runWithContext(context, async () => {
      seen.push(currentContext());
      await Promise.resolve();
      seen.push(currentContext());
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      seen.push(currentContext());
      await Promise.all([Promise.resolve().then(() => seen.push(currentContext()))]);
    });
    expect(seen).toEqual([context, context, context, context]);
    expect(currentContext()).toBeUndefined();
  });

  it("is kept apart between pieces of work that run at the same time", async () => {
    const other: TraceContext = { ...context, traceId: "1".repeat(32), messageId: "m2" };
    const seen: string[] = [];
    await Promise.all([
      runWithContext(context, async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        seen.push(`a:${currentContext()?.traceId}`);
      }),
      runWithContext(other, async () => {
        await Promise.resolve();
        seen.push(`b:${currentContext()?.traceId}`);
      }),
    ]);
    expect(seen.sort()).toEqual([`a:${context.traceId}`, `b:${other.traceId}`]);
  });
});

describe("propagation", () => {
  it("gives the headers that continue the trace for the same message", () => {
    const withIds = { ...context, messageId: "m-1", correlationId: "c-1" };
    expect(propagationHeaders(withIds)).toEqual({
      traceparent: TRACEPARENT,
      baggage: "libredi.message_id=m-1,libredi.correlation_id=c-1",
    });
    expect(propagationHeaders(context)).toEqual({ traceparent: TRACEPARENT });
    expect(propagationHeaders()).toEqual({});
  });

  it("uses the current context when none is given", () => {
    expect(runWithContext(context, () => propagationHeaders())).toEqual({
      traceparent: TRACEPARENT,
    });
  });

  it("is read back by the receiver", () => {
    const sent = propagationHeaders({ ...context, messageId: "m-1", correlationId: "c-1" });
    const received = remoteContextOf({
      traceparent: sent["traceparent"],
      baggage: sent["baggage"],
    });
    expect(received).toEqual({
      parent: { traceId: context.traceId, spanId: context.spanId, sampled: true },
      messageId: "m-1",
      correlationId: "c-1",
    });
  });

  it("joins the repeated headers of a request", () => {
    expect(
      remoteContextOf({ baggage: ["libredi.message_id=a", "libredi.correlation_id=b"] }),
    ).toEqual({
      parent: undefined,
      messageId: "a",
      correlationId: "b",
    });
  });

  it("gives the fields of a job that continues the work, with the names of the job envelope", () => {
    expect(traceFields({ ...context, messageId: "m-1" })).toEqual({
      traceparent: TRACEPARENT,
      messageId: "m-1",
    });
    expect(traceFields()).toEqual({});
  });
});
