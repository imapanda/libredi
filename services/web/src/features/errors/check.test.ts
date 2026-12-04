import { describe, expect, it } from "vitest";
import { checkRequestOf, rowOf } from "./check.ts";
import { checkInPlace } from "./check-in-place.ts";
import { VALID, WRONG_COUNT } from "./fixtures.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the check of a file", () => {
  it("finds nothing in a well-formed interchange", () => {
    const check = checkInPlace(bytes(VALID));
    expect(check).toMatchObject({ ok: true, issueCount: 0, complete: true });
  });

  it("gives each problem as plain data, with the byte at fault", () => {
    const check = checkInPlace(bytes(WRONG_COUNT));
    if (!check.ok) throw new Error("not checked");
    expect(check.errorCount).toBe(1);
    expect(check.issues).toEqual([
      expect.objectContaining({
        code: "UNT_COUNT_MISMATCH",
        severity: "error",
        tag: "UNT",
        element: 1,
        expected: "3",
        found: "4",
      }),
    ]);
    expect(WRONG_COUNT.slice(check.issues[0]?.offset).startsWith("4+1'")).toBe(true);
    expect(() => structuredClone(check)).not.toThrow();
  });

  it("stops where a cut-off file stops being readable", () => {
    const check = checkInPlace(bytes(VALID.slice(0, 60)));
    expect(check).toMatchObject({ ok: true, complete: false });
  });
});

describe("the row of a byte", () => {
  const starts = [0, 9, 40, 70];
  it("is the last row starting at or before it", () => {
    expect(rowOf(starts, 0)).toBe(0);
    expect(rowOf(starts, 8)).toBe(0);
    expect(rowOf(starts, 9)).toBe(1);
    expect(rowOf(starts, 69)).toBe(2);
    expect(rowOf(starts, 5000)).toBe(3);
  });
  it("is none before the first row, or in an empty table", () => {
    expect(rowOf([3], 1)).toBeUndefined();
    expect(rowOf([], 0)).toBeUndefined();
  });
});

describe("the messages the check worker takes", () => {
  const own = "https://console.example";
  const file = bytes(VALID);

  it("are the bytes of a file, from the page that created the worker", () => {
    expect(checkRequestOf({ origin: "", data: file }, own)).toBe(file);
    expect(checkRequestOf({ origin: own, data: file }, own)).toBe(file);
    expect(
      checkRequestOf({ origin: "https://elsewhere.example", data: file }, own),
    ).toBeUndefined();
    for (const data of [null, VALID, [85, 78, 66], file.buffer, new Uint16Array(2), { 0: 85 }]) {
      expect(checkRequestOf({ origin: "", data }, own)).toBeUndefined();
    }
  });
});
