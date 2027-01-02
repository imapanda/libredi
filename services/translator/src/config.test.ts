import { describe, expect, it } from "vitest";
import { capacityOf, mostMemoryMb, readConfig, workersFor } from "./config.ts";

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
    expect(config.maxInFlight).toBe(Math.min(config.poolSize * 32, 1024));
  });

  it("has a worker for each core, and no more than the memory holds with each at its limit", () => {
    // compose.yaml: 2 cores and 768 MiB.
    expect(workersFor(2, 768, 128)).toBe(2);
    expect(workersFor(16, 768, 128)).toBe(2);
    expect(workersFor(16, 64 * 1024, 128)).toBe(16);
    expect(workersFor(256, 1024 * 1024, 128)).toBe(64);
    // Smaller heaps leave room for more workers; and there is always one.
    expect(workersFor(16, 768, 16)).toBe(3);
    expect(workersFor(4, 256, 128)).toBe(1);
  });

  it("says what the replica can take, and whether its memory is enough", () => {
    const config = readConfig({ TRANSLATOR_POOL_SIZE: "3", TRANSLATOR_MEMORY_MB: "128" });
    expect(mostMemoryMb(config)).toBe(192 + 3 * 288);
    expect(capacityOf(config, 768)).toEqual({
      fits: false,
      fields: { workers: 3, callsAtOnce: 96, memoryNeededMb: 1056, memoryLimitMb: 768 },
    });
    expect(capacityOf(config, 1056).fits).toBe(true);
  });

  it("reads the settings of the environment", () => {
    expect(
      readConfig({
        ARCHIVE_DIR: "/archive",
        TRANSLATOR_POOL_SIZE: "3",
        TRANSLATOR_TIMEOUT_MS: "250",
        TRANSLATOR_MEMORY_MB: "64",
        TRANSLATOR_MAX_IN_FLIGHT: "5",
        TRANSLATOR_MAX_WAIT_MS: "700",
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
      maxWaitMs: 700,
      maxInputBytes: 1000,
    });
    // Empty is not set.
    expect(readConfig({ ARCHIVE_DIR: "", TRANSLATOR_POOL_SIZE: "" }).archiveDir).toBeUndefined();
  });

  it("scales the queue with the pool unless it is set", () => {
    expect(readConfig({ TRANSLATOR_POOL_SIZE: "4" }).maxInFlight).toBe(128);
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
    ["TRANSLATOR_MAX_WAIT_MS", "25001"],
    ["TRANSLATOR_MAX_INPUT_BYTES", "67108865"],
  ])("refuses %s=%s at start", (name, value) => {
    expect(() => readConfig({ [name]: value })).toThrow(new RegExp(`^${name} must be`));
  });
});
