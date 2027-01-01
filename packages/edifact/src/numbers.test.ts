import { describe, expect, it } from "vitest";
import {
  parseMessages,
  type RegistryView,
  readMessage,
  type ValidationIssue,
  validate,
} from "./index.ts";
import { bytesOf } from "./testing/helpers.ts";

/*
 * Numbers, as partners write them. What can be read in one way only is read, and what could be one
 * and a half or fifteen hundred is not guessed.
 */

const registry: RegistryView = {
  directory: { agency: "ZZ", version: "Z", release: "00A" },
  dataElements: { N015: { name: "quantity", type: "n", minLength: 1, maxLength: 5 } },
  composites: {},
  segments: { QQQ: { elements: [{ ref: "N015", status: "M", maxOccurs: 9 }] } },
  codeLists: {},
  messages: { TEST: { nodes: [{ kind: "segment", tag: "QQQ", status: "M" }] } },
};

const file = (value: string, una = "", version = "3") => {
  const date = version === "4" ? "20301015" : "301015";
  return bytesOf(
    `${una}UNB+UNOB:${version}+A+B+${date}:0830+R1'UNH+1+TEST:Z:00A:ZZ'QQQ+${value}'UNT+3+1'UNZ+1+R1'`,
  );
};
const issueOf = (bytes: Uint8Array): ValidationIssue | undefined => {
  const { issues } = validate(bytes, { registries: [registry] });
  expect(issues.length).toBeLessThan(2);
  return issues[0];
};
/** The number as a mapping gets it, or the code of the issue that refuses it. */
function read(value: string, una?: string, version?: string): string {
  const bytes = file(value, una, version);
  const issue = issueOf(bytes);
  if (issue !== undefined) {
    return issue.code;
  }
  const [message] = [...parseMessages(bytes)];
  const document = readMessage(message as never, [registry]) as { QQQ: { e1: string | string[] } };
  return String(document.QQQ.e1);
}

const POINT = "UNA:+.? '";
const COMMA = "UNA:+,? '";

describe("a number", () => {
  it.each([
    ["12", "12"],
    ["-12", "-12"],
    ["0", "0"],
    ["00012", "12"],
    ["1.5", "1.5"],
    ["-0.50", "-0.50"],
    [".5", "0.5"],
    ["5.", "5"],
    // The sign and the mark do not count in the length of five.
    ["-123.45", "-123.45"],
  ])("%s is read as %s", (written, expected) => {
    expect(read(written, POINT)).toBe(expected);
  });

  it.each([
    "?+12", // a plus sign
    "12-", // a sign after the digits, as some ERPs print it
    "- 12",
    "--12",
    "1 234",
    "1.2.3",
    "1,234.5", // separators of thousands
    "1.234,5",
    "1E3",
    "0x1F",
    "-",
    ".",
    "-.",
    "1/2",
    "12PCE",
  ])("%s is not one", (written) => {
    for (const una of [POINT, COMMA, ""]) {
      expect(read(written, una), una).toBe("INVALID_DATA_TYPE");
    }
  });

  it("is told with the marks it may have", () => {
    expect(issueOf(file("ONE", COMMA))?.expected).toContain('with "," as');
    expect(issueOf(file("ONE"))?.expected).toContain('with "." or "," as');
  });

  it("is too long from the sixth digit, zeros included, wherever the mark is", () => {
    expect(read("123456", POINT)).toBe("VALUE_TOO_LONG");
    expect(read("000012", POINT)).toBe("VALUE_TOO_LONG");
    expect(read("-1234.56", POINT)).toBe("VALUE_TOO_LONG");
    expect(issueOf(file("-1234.56", POINT))).toMatchObject({
      expected: "5 characters",
      found: "6 characters",
    });
  });
});

describe("the decimal mark", () => {
  it("is the one of the UNA string before syntax version 4, and only that one", () => {
    expect(read("1,5", COMMA)).toBe("1.5");
    expect(read("1.5", COMMA)).toBe("INVALID_DATA_TYPE");
    expect(read("1,5", POINT)).toBe("INVALID_DATA_TYPE");
    expect(read("1,234", COMMA)).toBe("1.234");
    expect(read("1?,5", COMMA)).toBe("1.5");
  });

  it("is a point or a comma without a UNA string, and in version 4 whatever the UNA string says", () => {
    for (const [una, version] of [
      ["", "3"],
      ["", "1"],
      ["", "4"],
      ["UNA:+.?*'", "4"],
      ["UNA:+,?*'", "4"],
    ] as const) {
      const where = `${una} ${version}`;
      expect(read("1,5", una, version), where).toBe("1.5");
      expect(read("1.5", una, version), where).toBe("1.5");
      expect(read("-12,25", una, version), where).toBe("-12.25");
      expect(read("1?,25", una, version), where).toBe("1.25");
      expect(read(",5", una, version), where).toBe("0.5");
    }
  });

  it("is not guessed when it could separate thousands: the other mark before three digits", () => {
    for (const [written, una, version] of [
      ["1,500", "", "3"],
      ["-12,500", "", "3"],
      ["1,500", "UNA:+.?*'", "4"],
      ["1.500", "UNA:+,?*'", "4"],
      ["1?,500", "", "3"],
    ] as const) {
      const bytes = file(written, una, version);
      expect(issueOf(bytes), `${written} ${una}`).toMatchObject({
        code: "AMBIGUOUS_NUMBER",
        severity: "error",
        layer: "element",
        position: { segment: 3, tag: "QQQ", element: 1 },
        message: expect.stringContaining("could be"),
        hint: expect.stringContaining("UNA"),
      });
      // A partner's rules may let it through: then it is the text that was written, for the mapping
      // to refuse or to convert, and not a number that Libredi chose.
      const overrides = [
        { directory: registry.directory, severity: { AMBIGUOUS_NUMBER: "off" } } as const,
      ];
      expect(validate(bytes, { registries: [registry], overrides }).issues).toEqual([]);
      const [message] = [...parseMessages(bytes)];
      expect(readMessage(message as never, [registry])).toMatchObject({
        QQQ: { e1: [written.replace("?", "")] },
      });
    }
    // The declared mark, or the point without a UNA string, is not in doubt.
    expect(read("1.500", "", "3")).toBe("1.500");
    expect(read("1,500", "UNA:+,?*'", "4")).toBe("1.500");
    // Nor is a mark that could not separate thousands.
    for (const [written, expected] of [
      ["0,500", "0.500"],
      ["01,500", "1.500"],
      [",500", "0.500"],
      ["1,50", "1.50"],
      ["1,5000", "1.5000"],
    ] as const) {
      expect(read(written, "", "3"), written).toBe(expected);
    }
  });

  it("may differ from one repetition to the next, each read on its own", () => {
    expect(read("1,5*2.5*3", "", "4")).toBe("1.5,2.5,3");
  });
});
