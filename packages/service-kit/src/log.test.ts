import { afterEach, describe, expect, it, vi } from "vitest";
import { runWithContext } from "./context.ts";
import { createLogger, errorDetails, errorFields, readLogLevel } from "./log.ts";

afterEach(() => vi.restoreAllMocks());

function capture() {
  const written: Record<string, unknown>[] = [];
  vi.spyOn(console, "info").mockImplementation((line: string) => {
    written.push(JSON.parse(line) as Record<string, unknown>);
  });
  return written;
}

describe("createLogger", () => {
  it("writes one JSON object per line, with the time, level, message and service first", () => {
    const written = capture();
    createLogger({ service: "api", level: "debug" }).info("listening", { port: 8080 });
    expect(Object.keys(written[0] ?? {})).toEqual(["time", "level", "msg", "service", "port"]);
    expect(written[0]).toMatchObject({
      level: "info",
      msg: "listening",
      service: "api",
      port: 8080,
    });
    expect(new Date(String(written[0]?.["time"])).toISOString()).toBe(written[0]?.["time"]);
  });

  it("carries the ids of the work that runs, so that a message can be followed", () => {
    const written = capture();
    const logger = createLogger({ service: "worker" });
    logger.info("outside");
    runWithContext(
      {
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
        sampled: true,
        messageId: "m-1",
        correlationId: "c-1",
      },
      () => logger.info("inside"),
    );
    runWithContext({ traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: false }, () =>
      logger.info("no message"),
    );
    expect(written[0]).not.toHaveProperty("traceId");
    expect(written[1]).toMatchObject({
      traceId: "a".repeat(32),
      spanId: "b".repeat(16),
      messageId: "m-1",
      correlationId: "c-1",
    });
    expect(written[2]).toHaveProperty("traceId");
    expect(written[2]).not.toHaveProperty("messageId");
  });

  it("does not let a field of a call replace the standard ones", () => {
    const written = capture();
    runWithContext({ traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true }, () =>
      createLogger({ service: "api" }).info("real", {
        service: "forged",
        level: "debug",
        msg: "forged",
        time: "yesterday",
        traceId: "forged",
        messageId: "forged id\n",
        extra: 1,
      }),
    );
    expect(written[0]).toMatchObject({
      service: "api",
      level: "info",
      msg: "real",
      traceId: "a".repeat(32),
      extra: 1,
    });
    expect(written[0]).not.toHaveProperty("messageId");
    expect(written[0]?.["time"]).not.toBe("yesterday");
  });

  it("keeps the message a call names when its work has none, and never in place of the work's", () => {
    const written = capture();
    const logger = createLogger({ service: "worker" });
    logger.warn("alert sent", { messageId: "m-1", correlationId: "run-1" });
    expect(written[0]).toMatchObject({ messageId: "m-1", correlationId: "run-1" });
    const context = { traceId: "a".repeat(32), spanId: "b".repeat(16), sampled: true };
    runWithContext({ ...context, messageId: "m-2" }, () =>
      logger.info("job done", { messageId: "m-1" }),
    );
    expect(written[1]).toMatchObject({ messageId: "m-2", traceId: "a".repeat(32) });
  });

  it("writes only what the level lets through", () => {
    const written = capture();
    const logger = createLogger({ service: "api", level: "warn" });
    logger.debug("a");
    logger.info("b");
    logger.warn("c");
    logger.error("d");
    expect(written.map((line) => line["msg"])).toEqual(["c", "d"]);
  });

  it("takes its level from LOG_LEVEL, and a wrong one is info", () => {
    expect(readLogLevel({ LOG_LEVEL: "DEBUG" })).toBe("debug");
    expect(readLogLevel({ LOG_LEVEL: "error" })).toBe("error");
    expect(readLogLevel({ LOG_LEVEL: "loud" })).toBe("info");
    expect(readLogLevel({})).toBe("info");
  });

  it("is one line even when a field has a line break", () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    createLogger({ service: "api" }).info("x", { text: "a\nb" });
    expect(String(spy.mock.calls[0]?.[0])).not.toContain("\n");
  });
});

describe("errorFields", () => {
  it("tells the name, the code and the position of an error, and never its text or its stack", () => {
    const quoted = new TypeError("price 12.50 is not allowed for GLN 3012345678908");
    expect(errorFields(quoted)).toEqual({ errorName: "TypeError" });
    const failure = Object.assign(new Error("value 'ACME GmbH' is too long"), {
      name: "MappingError",
      code: "EXPRESSION_FAILED",
      position: 14,
    });
    expect(errorFields(failure)).toEqual({
      errorName: "MappingError",
      errorCode: "EXPRESSION_FAILED",
      errorPosition: 14,
    });
    expect(JSON.stringify(errorFields(failure))).not.toContain("ACME");
    // Something that is not an Error says nothing of what it holds.
    expect(errorFields("a string with 12.50 in it")).toEqual({ errorName: "non-error" });
    expect(errorFields(42)).toEqual({ errorName: "non-error" });
    expect(errorFields(null)).toEqual({ errorName: "non-error" });
  });

  it("keeps the text for the debug level, where it is said to be able to hold data", () => {
    const details = errorDetails(new TypeError("broken"));
    expect(details).toMatchObject({ error: "broken" });
    expect(String(details["stack"])).toContain("TypeError: broken");
    expect(errorDetails("plain")).toEqual({ error: "plain" });
    expect(errorDetails(42)).toEqual({ error: "42" });
  });
});
