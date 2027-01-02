import { describe, expect, it } from "vitest";
import { defaultFolder, holdsHome, ToolProblem } from "./files.ts";

describe("the folder read when none is given", () => {
  it("is the working directory, unless that opens the user's own folder or the disk", () => {
    for (const cwd of ["/home/edi/work", "/srv/samples", "/home/edith"]) {
      expect(defaultFolder(cwd, "/home/edi")).toBe(cwd);
    }
    for (const cwd of ["/home/edi", "/home", "/"]) {
      expect(() => defaultFolder(cwd, "/home/edi")).toThrow(ToolProblem);
      expect(() => defaultFolder(cwd, "/home/edi")).toThrow(
        /name the folder of your EDIFACT files/,
      );
    }
    expect(() => defaultFolder("/", "/root")).toThrow(ToolProblem);
    expect([
      holdsHome("/home/edi/drafts", "/home/edi"),
      holdsHome("/home/edi", "/home/edi"),
    ]).toEqual([false, true]);
  });
});
