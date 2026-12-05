import { describe, expect, it } from "vitest";
import { ConfigError, readConfig } from "./config.ts";

/* The configuration of the worker from its environment. */

describe("the configuration of the worker", () => {
  it("handles four jobs of the pipeline at a time, one read at once by each consumer (ADR 12)", () => {
    const config = readConfig({});
    expect(config.concurrency).toBe(4);
    expect(config.batch).toBe(1);
    expect(config.notify).toBe(true);
  });

  it("takes another number of jobs at a time, and refuses one that is not a whole number from 1 to 32", () => {
    expect(readConfig({ LIBREDI_WORKER_CONCURRENCY: "8" }).concurrency).toBe(8);
    for (const value of ["0", "33", "2.5", "many"]) {
      expect(() => readConfig({ LIBREDI_WORKER_CONCURRENCY: value })).toThrow(ConfigError);
    }
  });
});
