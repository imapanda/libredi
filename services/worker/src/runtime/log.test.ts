import type { Outcome } from "@libredi/queue";
import { runWithContext } from "@libredi/service-kit";
import { describe, expect, it } from "vitest";
import { deferralNotice, leveled, logLine, outcomeEntries } from "./log.ts";

// Values of a partner's document, as an engine quotes them in an error (#400).
const QUOTED = /12\.50|5412345000013|Example Retail/;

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

  it("have the format of every service, with the trace and the message of the job that runs", () => {
    const context = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa09a902b7",
      sampled: true,
      messageId: "0190f4a0-0000-7000-8000-000000000001",
    };
    const [entry = {}] = outcomeEntries("messages", retry);
    const line = JSON.parse(runWithContext(context, () => logLine("worker", entry)));
    expect(Object.keys(line).slice(0, 7)).toEqual([
      "time",
      "level",
      "msg",
      "service",
      "traceId",
      "spanId",
      "messageId",
    ]);
    expect(line).toMatchObject({
      level: "warn",
      msg: "job",
      service: "worker",
      traceId: context.traceId,
      messageId: context.messageId,
      queue: "messages",
      result: "retry",
    });
    // The message that an entry names is the one it is about; without a job, no id.
    const other = { msg: "given up", messageId: "0190f4a0-0000-7000-8000-000000000002" };
    expect(JSON.parse(runWithContext(context, () => logLine("worker", other)))).toMatchObject({
      level: "info",
      messageId: other.messageId,
    });
    expect(JSON.parse(logLine("worker", { msg: "consuming" }))).not.toHaveProperty("traceId");
  });

  it("say when what a job given up should have recorded was not, by the kind of error only", () => {
    const entries = outcomeEntries("messages", {
      ...dead,
      messageId: "0190c2a4-7b2e-7c3d-8e4f-000000000001",
      hookFailed: { errorName: "DatabaseError", errorCode: "23514", error: "price 12.50" },
    });
    const shown = entries.filter((entry) => entry["level"] !== "debug");
    expect(shown).toMatchObject([
      { level: "error", msg: "job", msgId: "7", errorName: "MappingFailed" },
      {
        level: "error",
        msg: "a job given up is not recorded on its message",
        queue: "messages",
        msgId: "7",
        // The message that stays as it was: what a person looks for.
        messageId: "0190c2a4-7b2e-7c3d-8e4f-000000000001",
        errorName: "DatabaseError",
        errorCode: "23514",
      },
    ]);
    expect(JSON.stringify(shown)).not.toMatch(QUOTED);
    expect(shown[0]).not.toHaveProperty("hookFailed");
  });

  it("are written from the level of LOG_LEVEL up, info by default", () => {
    const lines: Record<string, unknown>[] = [];
    const write = (entry: Record<string, unknown>) => lines.push(entry);
    const atInfo = leveled(write, {});
    for (const entry of outcomeEntries("messages", dead)) atInfo(entry);
    atInfo({ level: "error", msg: "cannot start" });
    atInfo({ msg: "no level is info" });
    expect(lines.map((line) => line["level"] ?? "info")).toEqual(["error", "error", "info"]);
    expect(JSON.stringify(lines)).not.toMatch(QUOTED);

    lines.length = 0;
    const atDebug = leveled(write, { LOG_LEVEL: "debug" });
    for (const entry of outcomeEntries("messages", dead)) atDebug(entry);
    expect(lines.map((line) => line["level"])).toEqual(["error", "debug"]);
    lines.length = 0;
    leveled(write, { LOG_LEVEL: "warn" })({ level: "info", msg: "x" });
    expect(lines).toEqual([]);
  });
});

describe("the notice of jobs that wait for something that is down", () => {
  const waiting = (errorName: string): Outcome => ({
    msgId: "1",
    result: "deferred",
    delaySeconds: 300,
    errorName,
    error: `${errorName}: quotes 12.50`,
  });

  it("is given at once, then once a minute for each cause, with how many jobs were put back", () => {
    let now = 0;
    const lines: Record<string, unknown>[] = [];
    const tell = deferralNotice(
      (entry) => lines.push(entry),
      () => now,
    );
    for (let i = 0; i < 1_000; i++) tell("messages", waiting("TranslatorUnavailable"));
    tell("messages", waiting("ArchiveUnavailable"));
    tell("messages", { msgId: "2", result: "done" });
    expect(lines).toMatchObject([
      { level: "warn", queue: "messages", errorName: "TranslatorUnavailable", jobs: 1 },
      { level: "warn", queue: "messages", errorName: "ArchiveUnavailable", jobs: 1 },
    ]);
    now = 60_000;
    tell("messages", waiting("TranslatorUnavailable"));
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatchObject({ errorName: "TranslatorUnavailable", jobs: 1_000 });
    expect(JSON.stringify(lines)).not.toMatch(QUOTED);
    // The jobs themselves are told at debug.
    expect(
      outcomeEntries("messages", waiting("TranslatorUnavailable")).map((entry) => entry["level"]),
    ).toEqual(["debug", "debug"]);
  });
});
