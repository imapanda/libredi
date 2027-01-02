import { describe, expect, it } from "vitest";
import { firstDifference } from "./check.ts";
import { bytes } from "./test-support.ts";

describe("where two files first differ", () => {
  it.each([
    ["a\nb\n", "a\nb\n", undefined],
    // The line end after the last line does not count.
    ["a\nb\n", "a\nb", undefined],
    ["a\r\nb\r\n", "a\r\nb", undefined],
    ["a\nb\n", "a\nc\n", 2],
    ["a\nb\n", "a\nbc\n", 2],
    ["a\nb\n", "a\nb\nc\n", 3],
    ["a\nb\n\n", "a\nb\n", 3],
    ["a\r\nb\r\nc", "a\r\nb", 3],
    ["a\r\nb", "a\nb", 1],
    ["", "a\n", 1],
    ["", "", undefined],
  ])("%j and %j: line %j", (one, other, line) => {
    expect(firstDifference(bytes(one), bytes(other))).toBe(line);
    expect(firstDifference(bytes(other), bytes(one))).toBe(line);
  });
});
