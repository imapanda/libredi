import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT, readPort, readWholeNumber } from "./config.ts";

describe("readPort", () => {
  it("defaults to 8080 when PORT is missing or empty", () => {
    expect(DEFAULT_PORT).toBe(8080);
    expect(readPort({})).toBe(8080);
    expect(readPort({ PORT: "" })).toBe(8080);
  });

  it("reads any valid TCP port", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 65535 }), (port) => {
        expect(readPort({ PORT: String(port) })).toBe(port);
      }),
    );
  });

  it("rejects ports outside 1..65535", () => {
    for (const bad of ["0", "65536", "99999"]) {
      expect(() => readPort({ PORT: bad })).toThrow(/PORT/);
    }
  });

  it("rejects near misses of a port number", () => {
    for (const bad of ["1e3", "0x50", "80.0", " 80", "80 ", "+80", "-80", "8080\n", "123456"]) {
      expect(() => readPort({ PORT: bad }), JSON.stringify(bad)).toThrow(/PORT/);
    }
  });

  it("rejects values that are not plain integers", () => {
    fc.assert(
      fc.property(
        fc.string().filter((value) => value !== "" && !/^\d{1,5}$/.test(value)),
        (value) => {
          expect(() => readPort({ PORT: value })).toThrow(/PORT/);
        },
      ),
    );
  });
});

describe("readWholeNumber", () => {
  const read = (value: string | undefined, range = { most: 100 }) =>
    readWholeNumber(value === undefined ? {} : { PLACES: value }, "PLACES", 7, range);

  it("is the fallback when the variable is unset or empty, and its value otherwise", () => {
    expect([read(undefined), read(""), read("1"), read("100")]).toEqual([7, 7, 1, 100]);
    expect(readWholeNumber({ PLACES: "0" }, "PLACES", 7, { least: 0, most: 5 })).toBe(0);
  });

  it.each(["0", "101", "-1", "1.5", "1e2", "010", " 5", "many"])("refuses %j", (value) => {
    expect(() => read(value)).toThrow(
      `PLACES must be a whole number from 1 to 100, got "${value}"`,
    );
  });
});
