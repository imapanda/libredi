import { describe, expect, it } from "vitest";
import { formatIssue, type ValidationReport, validate } from "./index.ts";
import { bytesOf, GS, interchange, isa } from "./testing/helpers.ts";

const check = (text: string, options = {}): ValidationReport => validate(bytesOf(text), options);
const where = (report: ValidationReport): unknown[] =>
  report.issues.map(({ code, position, expected }) => [
    code,
    position.segment,
    position.tag,
    position.element,
    expected,
  ]);

const SET = ["ST*Q50*0001", "QHD*1", "SE*3*0001"];
const group = (...sets: string[][]): string[] => [GS, ...sets.flat(), `GE*${sets.length}*1`];

describe("counts and control numbers", () => {
  it("counts every segment of a transaction set, and each on its own", () => {
    const second = ["ST*Q50*0002", "QHD*1", "QHD*2", "SE*5*0002"];
    expect(where(check(interchange(group(SET, second))))).toEqual([
      ["SE_COUNT_MISMATCH", 9, "SE", 1, "4"],
    ]);
  });

  it("compares a count as a number, however many zeros it has", () => {
    const text = interchange([GS, "ST*Q50*0001", "SE*0000000002*0001", "GE*01*1"]);
    expect(check(text).issues).toEqual([]);
    const wrong = check(text.replace("0000000002", "0000000009"));
    expect(wrong.issues[0]).toMatchObject({ expected: "2", found: "9" });
  });

  it("compares the numbers of groups and interchanges as numbers, those of sets as text", () => {
    const text = interchange([...group(SET)]).replace("GE*1*1", "GE*1*001");
    expect(check(text).issues).toEqual([]);
    expect(check(text.replace("IEA*1*000000001", "IEA*1*1")).issues).toEqual([]);
    expect(where(check(text.replace("SE*3*0001", "SE*3*1")))).toEqual([
      ["SE_CONTROL_NUMBER_MISMATCH", 5, "SE", 2, "0001"],
    ]);
  });

  it("does not compare what is missing or is not a number, which is its own issue", () => {
    expect(where(check(interchange([GS, "ST*Q50", "SE", "GE*X*Y"])))).toEqual([
      ["MISSING_MANDATORY_ELEMENT", 3, "ST", 2, "the transaction set control number"],
      ["MISSING_MANDATORY_ELEMENT", 4, "SE", 1, "the number of segments"],
      ["MISSING_MANDATORY_ELEMENT", 4, "SE", 2, "the transaction set control number"],
      ["INVALID_DATA_TYPE", 5, "GE", 1, "a whole number"],
      ["INVALID_DATA_TYPE", 5, "GE", 2, "a whole number"],
    ]);
    const group = check(interchange([GS.replace("*1*Q*", "*1A*Q*"), ...SET, "GE*1*1"]));
    expect(where(group)).toEqual([["INVALID_DATA_TYPE", 2, "GS", 6, "a whole number"]]);
  });

  it("notices a control number used twice in a group or an interchange, not in two", () => {
    const again = [GS, ...SET, "GE*1*1"];
    const report = check(interchange([...group(SET, SET), ...again], 2));
    expect(where(report)).toEqual([
      ["DUPLICATE_CONTROL_NUMBER", 6, "ST", 2, "group"],
      ["DUPLICATE_CONTROL_NUMBER", 10, "GS", 6, "interchange"],
    ]);
    expect(report).toMatchObject({ valid: true, warningCount: 2, errorCount: 0 });
    // The number of a group is a number, the one of a transaction set is text: as they are compared.
    const padded = check(
      interchange(
        [
          ...group(["ST*Q50*1", "SE*2*1"], ["ST*Q50*01", "SE*2*01"]),
          ...[GS.replace("*1*Q*", "*01*Q*"), "GE*0*01"],
        ],
        2,
      ),
    );
    expect(where(padded)).toEqual([
      ["DUPLICATE_CONTROL_NUMBER", 8, "GS", 6, "interchange"],
      ["EMPTY_GROUP", 9, "GE", null, null],
    ]);
    expect(report.issues[0]?.message).toBe(
      "The transaction set control number 0001 is used twice in the same group.",
    );
  });
});

describe("what is missing or out of place", () => {
  it("names everything that the end of the file leaves open, inside out", () => {
    expect(where(check(`${isa()}~${GS}~ST*Q50*0001~QHD*1~`))).toEqual([
      ["MISSING_ENVELOPE_SEGMENT", 5, null, null, "SE"],
      ["MISSING_ENVELOPE_SEGMENT", 5, null, null, "GE"],
      ["MISSING_ENVELOPE_SEGMENT", 5, null, null, "IEA"],
    ]);
  });

  it("does not say that what a cut took away is missing", () => {
    const report = check(`${isa()}~${GS}~ST*Q50*0001~QHD*1`);
    expect(where(report)).toEqual([["UNEXPECTED_END_OF_FILE", 4, "QHD", null, null]]);
    expect(report.complete).toBe(false);
  });

  it("says what an interchange lacks when the next one cannot be read, and not when it is cut itself", () => {
    const open = `${isa()}~${GS}~`;
    const next = check(`${open}${isa().slice(0, 50)}`);
    expect(
      next.issues.map(({ code, expected, interchange }) => [code, expected, interchange]),
    ).toEqual([
      ["MISSING_ENVELOPE_SEGMENT", "GE", 0],
      ["MISSING_ENVELOPE_SEGMENT", "IEA", 0],
      ["UNEXPECTED_END_OF_FILE", null, 1],
    ]);
    expect(next.stoppedBy).toEqual(next.issues[2]);
    for (const rest of ["ST*Q50", "oops~", "ISAX*1~"]) {
      const report = check(`${open}${rest}`);
      expect(report.issues).toEqual([report.stoppedBy]);
      expect(report.stoppedBy?.interchange).toBe(0);
    }
  });

  it("says that IEA is missing, and not that padding is a segment", () => {
    for (const padding of ["\x1a", "\0\0\0", "  \r\n"]) {
      expect(where(check(`${isa()}~${GS}~GE*0*1~${padding}`)).slice(1)).toEqual([
        ["MISSING_ENVELOPE_SEGMENT", 4, null, null, "IEA"],
      ]);
    }
  });

  it("closes an interchange at the ISA of the next", () => {
    const report = check(`${isa()}~${GS}~${interchange(group(SET))}`);
    expect(where(report)).toEqual([
      ["MISSING_ENVELOPE_SEGMENT", 3, null, null, "GE"],
      ["MISSING_ENVELOPE_SEGMENT", 3, null, null, "IEA"],
    ]);
    expect(report).toMatchObject({ interchangeCount: 2, groupCount: 2, transactionSetCount: 1 });
  });

  it("finds a missing SE at whatever comes instead", () => {
    const open = ["ST*Q50*0001", "QHD*1"];
    for (const [body, groups, tag] of [
      [[...group([...open, ...["ST*Q50*0002", "SE*2*0002"]])].with(-1, "GE*2*1"), 1, "ST"],
      [group(open), 1, "GE"],
      [[GS, ...open, GS.replace("*1*Q*", "*2*Q*"), ...SET, "GE*1*2"], 2, "GS"],
      [[GS, ...open], 1, "IEA"],
    ] as [string[], number, string][]) {
      const issues = check(interchange(body, groups)).issues;
      expect(issues[0]).toMatchObject({
        code: "MISSING_ENVELOPE_SEGMENT",
        expected: "SE",
        found: tag,
        position: { segment: 5, tag },
      });
      expect(issues.every((issue) => issue.code === "MISSING_ENVELOPE_SEGMENT")).toBe(true);
    }
  });

  it("says once that a group has no GS, however many transaction sets it holds", () => {
    const sets = [SET, ["ST*Q50*0002", "SE*2*0002"]].flat();
    expect(where(check(interchange([...sets, "GE*2*1"])))).toEqual([
      ["MISSING_ENVELOPE_SEGMENT", 2, "ST", null, "GS"],
    ]);
    expect(where(check(interchange(sets)))).toEqual([
      ["MISSING_ENVELOPE_SEGMENT", 2, "ST", null, "GS"],
      ["MISSING_ENVELOPE_SEGMENT", 7, "IEA", null, "GE"],
    ]);
  });

  it("does not know what an SE or a GE closes when nothing is open", () => {
    const report = check(interchange([GS, "SE*2*0001", ...SET, "GE*1*1", "GE*1*1"]));
    expect(where(report)).toEqual([
      ["UNEXPECTED_SEGMENT", 3, "SE", null, null],
      ["UNEXPECTED_SEGMENT", 8, "GE", null, null],
    ]);
    expect(report.issues[0]?.message).toContain("none is open here");
  });

  it("lets TA1 stand before the first group only", () => {
    expect(check(interchange(["TA1*Q*Q", ...group(SET)])).issues).toEqual([]);
    expect(check(interchange(["TA1*Q*Q"], 0)).issues).toEqual([]);
    expect(where(check(interchange([...group(SET), "TA1*Q*Q"])))).toEqual([
      ["UNEXPECTED_SEGMENT", 7, "TA1", null, null],
    ]);
  });
});

describe("the data of the envelope", () => {
  it("may say with a space that there is no repetition separator", () => {
    const text = interchange(group(SET)).replace("*0830*^*", "*0830* *");
    expect(check(text).issues).toEqual([]);
  });

  it("must be there in ISA, but for what authorizes the sender", () => {
    const blank = isa().replace("SAMPLESELLER   ", " ".repeat(15)).replace("301015", "      ");
    expect(where(check(`${blank}~TA1~IEA*0*000000001~`))).toEqual([
      ["MISSING_MANDATORY_ELEMENT", 1, "ISA", 8, "the receiver"],
      ["MISSING_MANDATORY_ELEMENT", 1, "ISA", 9, "the date"],
    ]);
  });

  it("has dates, times and numbers where it must", () => {
    const wrong = isa({ control: "A00000001" }).replace("*0830*", "*8:30*");
    expect(where(check(`${wrong}~TA1~IEA*0*A00000001~`))).toEqual([
      ["INVALID_DATA_TYPE", 1, "ISA", 10, "a time of 4 digits"],
      ["INVALID_DATA_TYPE", 1, "ISA", 13, "a number of 9 digits"],
      ["INVALID_DATA_TYPE", 3, "IEA", 2, "a whole number"],
    ]);
    const report = check(interchange(group(SET)).replace("20301015*0830", "2030-10-15*830"));
    expect(where(report)).toEqual([
      ["INVALID_DATA_TYPE", 2, "GS", 4, "a date of 6 or 8 digits"],
      ["INVALID_DATA_TYPE", 2, "GS", 5, "a time of 4 to 8 digits"],
    ]);
    expect(report.issues[0]?.message).toBe(
      "The GS segment has 2030-10-15 for the date (GS04), but the value must be a date of 6 or 8 digits.",
    );
  });

  it("does not ask for a date of six digits or a time with seconds to be written otherwise", () => {
    for (const written of ["301015*083015", "20301015*0830151", "20301015*08301599"]) {
      const text = interchange(group(SET)).replace("20301015*0830", written);
      expect(check(text).issues).toEqual([]);
    }
  });
});

describe("characters", () => {
  const body = (segment: string): string =>
    interchange(group(["ST*Q50*0001", segment, "SE*3*0001"]));

  it("reports a value once, at its first bad character, with its place", () => {
    const report = check(body("QTX*A*B^C:D\x07E\x08*F\x7f"));
    expect(
      report.issues.map(({ position, found }) => [
        position.element,
        position.repetition,
        position.component,
        found,
      ]),
    ).toEqual([
      [2, 2, 2, "byte 0x07"],
      [3, null, 1, "byte 0x7F"],
    ]);
  });

  it("accepts letters of any script in UTF-8, and no broken sequence", () => {
    expect(check(body("QTX*É漢😀~".slice(0, -1))).issues).toEqual([]);
    for (const bytes of [
      [0xc3], // cut
      [0xc3, 0x28], // not a continuation
      [0xc0, 0xaf], // longer than needed
      [0xe0, 0x80, 0xaf],
      [0xed, 0xa0, 0x80], // half of a pair
      [0xf0, 0x80, 0x80, 0xaf],
      [0xf4, 0x90, 0x80, 0x80], // past the last character
      [0xff],
      [0xc2, 0x85], // a control character, written in UTF-8
    ]) {
      const [before, after] = body("QTX*A?B").split("?") as [string, string];
      const text = Buffer.concat([Buffer.from(before), Buffer.from(bytes), Buffer.from(after)]);
      const report = validate(text);
      expect(report.issues.map((issue) => issue.code)).toEqual(["INVALID_CHARACTER"]);
      expect(report.issues[0]?.offset).toBe(before.length);
      expect(Buffer.from(bytes).toString("utf8")).toMatch(/�|\u0085/);
    }
  });

  it("accepts any letter in ISO 8859-1, and no control character", () => {
    const report = validate(bytesOf(body("QTX*CAFÉ*\u0085"), "latin1"), {
      encoding: "iso-8859-1",
    });
    expect(report.issues.map(({ position, found }) => [position.element, found])).toEqual([
      [2, "byte 0x85"],
    ]);
  });

  it("looks at ISA too, but not at the separators it holds", () => {
    const text = interchange(group(SET)).replace("SAMPLEBUYER ", "SAMPLEBUYER\x07");
    expect(where(check(text))).toEqual([
      ["INVALID_CHARACTER", 1, "ISA", 6, "utf-8 text without control characters"],
    ]);
    const controls = `${isa({ element: "\x1d", repetition: "\x1e", component: "\x1f" })}\x1c`;
    expect(check(`${controls}TA1\x1cIEA\x1d0\x1d000000001\x1c`).issues).toEqual([]);
  });
});

describe("the report", () => {
  it("keeps the first issues of the file, in order, and counts them all", () => {
    const sets = Array.from({ length: 50 }, (_none, i) => [`ST*Q50*${i}`, "QTX*\x07", `SE*9*${i}`]);
    const text = interchange(group(...sets));
    const all = check(text);
    expect(all).toMatchObject({ issueCount: 100, errorCount: 100, transactionSetCount: 50 });
    const offsets = all.issues.map((issue) => issue.offset);
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    const some = check(text, { maxIssues: 7 });
    expect(some.issues).toEqual(all.issues.slice(0, 7));
    expect(some).toMatchObject({ issueCount: 100, valid: false });
    expect(check(text, { maxIssues: 0 })).toMatchObject({ issues: [], issueCount: 100 });
  });

  it("always says what stopped it, and in which interchange an issue is", () => {
    const sets = Array.from({ length: 5 }, (_none, i) => [`ST*Q50*${i}`, `SE*9*${i}`]);
    const text = `${interchange([GS, "GE*0*1"])}${isa()}~${[GS, ...sets.flat(), "QTX*A"].join("~")}`;
    const report = check(text, { maxIssues: 3 });
    expect(report).toMatchObject({ issueCount: 7, complete: false });
    expect(report.issues.map((issue) => [issue.code, issue.interchange])).toEqual([
      ["EMPTY_GROUP", 0],
      ["SE_COUNT_MISMATCH", 1],
      ["SE_COUNT_MISMATCH", 1],
    ]);
    expect(report.stoppedBy).toMatchObject({
      code: "UNEXPECTED_END_OF_FILE",
      interchange: 1,
      offset: text.length,
    });
    expect(report.stoppedBy).toEqual(check(text).issues.at(-1));
    expect(formatIssue(report.stoppedBy as never)).toContain("(interchange 2, segment 13 QTX)");
    expect(check(interchange([GS, "GE*0*1"])).stoppedBy).toBeNull();
  });

  it("never quotes a control character or a long value of the file", () => {
    const report = check(interchange(group(["ST*Q50*0001", `SE*2*\x1b[31m${"A".repeat(90)}`])));
    const message = report.issues.find((i) => i.code === "SE_CONTROL_NUMBER_MISMATCH")?.message;
    expect(message).toBe(
      `SE02 closes transaction set ?[31m${"A".repeat(27)}..., but ST02 opened 0001.`,
    );
  });

  it("locates many issues in a time that grows with their number", () => {
    // One line, so that nothing but the last lookup says where to count from.
    const sets = Array.from({ length: 30_000 }, (_none, i) => [`ST*Q50*${i}`, `SE*9*${i}`]);
    const start = performance.now();
    const report = check(interchange(group(...sets)), { maxIssues: 1_000_000 });
    expect(report.issues).toHaveLength(30_000);
    expect(report.issues.at(-1)?.column).toBe((report.issues.at(-1)?.offset as number) + 1);
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("refuses a limit that is not valid", () => {
    for (const maxIssues of [-1, 1.5, Number.NaN]) {
      expect(() => check("", { maxIssues })).toThrow(RangeError);
    }
  });

  it("gives an issue as a block for a terminal", () => {
    const [issue] = check(
      interchange(group(SET)).replaceAll("~", "~\n").replace("SE*3", "SE*4"),
    ).issues;
    expect(formatIssue(issue as never)).toBe(
      [
        "error SE_COUNT_MISMATCH at line 5, column 4 (segment 5 SE, element 1)",
        "  SE01 gives the number of segments as 4, but the transaction set has 3 (ST and SE included).",
        "  Hint: Count the segments from ST to SE inclusive and write that number in the first element of SE.",
      ].join("\n"),
    );
  });
});
