import type { Outcome } from "@libredi/queue";
import { createLogger } from "@libredi/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { entriesTo, outcomeEntries } from "./log.ts";

// Values of a partner's document, as an engine quotes them in an error (#400).
const QUOTED = /12\.50|5412345000013|Example Retail/;

afterEach(() => vi.restoreAllMocks());

describe("the worker's log lines", () => {
  const dead: Outcome = {
    msgId: "7",
    result: "dead",
    errorName: "MappingFailed",
    errorCode: "MAPPING_FAILED",
    error: "MappingFailed: price 12.50 for GLN 5412345000013 (Example Retail) is not a number",
  };
  const retry: Outcome = {
    msgId: "8",
    result: "retry",
    delaySeconds: 20,
    errorName: "FormatError",
    error: "FormatError: line 3, cell 12.50",
  };

  it("say what kind of error a job had, and its text only at debug", () => {
    for (const outcome of [dead, retry]) {
      const entries = outcomeEntries("messages", outcome);
      const shown = entries.filter((entry) => entry["level"] !== "debug");
      expect(shown).toHaveLength(1);
      expect(shown[0]).toMatchObject({
        // A dead letter is for a person now, a retry soon (#439).
        level: outcome.result === "dead" ? "error" : "warn",
        msg: "job",
        queue: "messages",
        msgId: outcome.msgId,
        result: outcome.result,
        errorName: outcome.result === "dead" ? "MappingFailed" : "FormatError",
      });
      expect(JSON.stringify(shown)).not.toMatch(QUOTED);
      const debug = entries.filter((entry) => entry["level"] === "debug");
      expect(debug).toEqual([
        {
          level: "debug",
          msg: "job error",
          queue: "messages",
          msgId: outcome.msgId,
          error: outcome.error,
        },
      ]);
    }
    expect(outcomeEntries("messages", { msgId: "9", result: "done" })).toEqual([
      { level: "debug", msg: "job", queue: "messages", msgId: "9", result: "done" },
    ]);
    expect(outcomeEntries("messages", { msgId: "10", result: "lost" })).toEqual([
      { level: "warn", msg: "job", queue: "messages", msgId: "10", result: "lost" },
    ]);
    expect(outcomeEntries("messages", { msgId: "11", result: "released" })).toEqual([
      { level: "info", msg: "job", queue: "messages", msgId: "11", result: "released" },
    ]);
  });

  it("are written by the logger of every service, from the level of LOG_LEVEL up", () => {
    const lines: Record<string, unknown>[] = [];
    vi.spyOn(console, "info").mockImplementation((line: unknown) => {
      lines.push(JSON.parse(String(line)) as Record<string, unknown>);
    });
    const atInfo = entriesTo(createLogger({ service: "worker", level: "info" }));
    for (const entry of outcomeEntries("messages", dead)) atInfo(entry);
    atInfo({ level: "error", msg: "cannot start" });
    atInfo({ msg: "no level is info", messageId: "m-1" });
    expect(lines.map((line) => line["level"])).toEqual(["error", "error", "info"]);
    expect(JSON.stringify(lines)).not.toMatch(QUOTED);
    expect(lines[2]).toMatchObject({
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      msg: "no level is info",
      service: "worker",
      messageId: "m-1",
    });

    lines.length = 0;
    const atDebug = entriesTo(createLogger({ service: "worker", level: "debug" }));
    for (const entry of outcomeEntries("messages", dead)) atDebug(entry);
    expect(lines.map((line) => line["level"])).toEqual(["error", "debug"]);
  });
});
