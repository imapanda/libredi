import { describe, expect, it } from "vitest";
import { readConfig } from "./config.ts";

describe("readConfig", () => {
  it("has defaults, and no archive until one is given", () => {
    const config = readConfig({});
    expect(config).toMatchObject({
      archiveDir: undefined,
      timeoutMs: 1000,
      memoryMb: 128,
      // A hostile mapping can exhaust a heap: processes, and none of them kept while idle.
      isolation: "process",
      idleMs: 30_000,
      maxInputBytes: 8 * 1024 * 1024,
    });
    expect(config.poolSize).toBeGreaterThanOrEqual(1);
    expect(config.maxInFlight).toBe(config.poolSize * 8);
  });

  it("reads the settings of the environment", () => {
    expect(
      readConfig({
        ARCHIVE_DIR: "/archive",
        TRANSLATOR_POOL_SIZE: "3",
        TRANSLATOR_TIMEOUT_MS: "250",
        TRANSLATOR_MEMORY_MB: "64",
        TRANSLATOR_MAX_IN_FLIGHT: "5",
        TRANSLATOR_MAX_INPUT_BYTES: "1000",
        TRANSLATOR_ISOLATION: "thread",
        TRANSLATOR_IDLE_MS: "0",
        TRANSLATOR_ARCHIVE_TIMEOUT_MS: "500",
      }),
    ).toEqual({
      archiveDir: "/archive",
      poolSize: 3,
      timeoutMs: 250,
      memoryMb: 64,
      archiveTimeoutMs: 500,
      isolation: "thread",
      idleMs: 0,
      maxInFlight: 5,
      maxInputBytes: 1000,
    });
    // Empty is not set.
    expect(readConfig({ ARCHIVE_DIR: "", TRANSLATOR_POOL_SIZE: "" }).archiveDir).toBeUndefined();
  });

  it("scales the queue with the pool unless it is set", () => {
    expect(readConfig({ TRANSLATOR_POOL_SIZE: "4" }).maxInFlight).toBe(32);
  });

  it.each([
    ["TRANSLATOR_POOL_SIZE", "0"],
    ["TRANSLATOR_POOL_SIZE", "two"],
    ["TRANSLATOR_POOL_SIZE", "-1"],
    ["TRANSLATOR_TIMEOUT_MS", "0"],
    ["TRANSLATOR_TIMEOUT_MS", "1.5"],
    ["TRANSLATOR_MEMORY_MB", "8"],
    ["TRANSLATOR_MAX_IN_FLIGHT", "0"],
    ["TRANSLATOR_MAX_INPUT_BYTES", "1e6"],
    ["TRANSLATOR_IDLE_MS", "-1"],
    ["TRANSLATOR_ISOLATION", "container"],
    ["TRANSLATOR_ARCHIVE_TIMEOUT_MS", "0"],
    // Above these, a replica holds more than a machine has, or runs for longer than its caller waits.
    ["TRANSLATOR_POOL_SIZE", "65"],
    ["TRANSLATOR_TIMEOUT_MS", "25001"],
    ["TRANSLATOR_ARCHIVE_TIMEOUT_MS", "25001"],
    ["TRANSLATOR_MEMORY_MB", "2049"],
    ["TRANSLATOR_MAX_IN_FLIGHT", "1025"],
    ["TRANSLATOR_MAX_INPUT_BYTES", "67108865"],
  ])("refuses %s=%s at start", (name, value) => {
    expect(() => readConfig({ [name]: value })).toThrow(new RegExp(`^${name} must be`));
  });
});
