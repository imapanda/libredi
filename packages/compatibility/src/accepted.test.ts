import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { expectNoBreak, noLongerBreaks, notAccepted, problemsOf } from "./accepted.ts";
import { baseline, workingTree } from "./baseline.ts";

const entry = {
  breaks: ["metric a: is removed", "metric b: is removed"],
  why: "Nobody ever wrote them, and the alert reads another one.",
  note: "docs/upgrades.md#contracts-between-services",
};
const file = (...accepted: object[]) => ({ since: baseline.release, accepted }) as never;

describe("the accepted breaks", () => {
  it("leave out what a person accepted, and say how the rest shows", () => {
    const breaks = ["metric a: is removed", "metric c: is removed", { what: "x: fails", how: "y" }];
    expect(notAccepted(breaks, [entry])).toEqual(["metric c: is removed", "x: fails\n  y"]);
  });

  it("say what to do with the others: what breaks, and the entry to add, ready to paste", () => {
    const breaks = ['x "y": fails', { what: "z: is refused", how: "a reason" }];
    expect(() => expectNoBreak(["metric a: is removed"], "v1", false, [entry])).not.toThrow();
    const message = (unreleased: boolean) => {
      try {
        expectNoBreak(breaks, "v1", unreleased, [entry]);
      } catch (error) {
        return (error as Error).message;
      }
      return "";
    };
    const pasted = (text: string) => parse(text.slice(text.indexOf("  - breaks:")));
    expect(message(false)).toContain("- z: is refused\n  a reason");
    expect(pasted(message(false))).toEqual([
      {
        breaks: ['x "y": fails', "z: is refused"],
        why: expect.any(String),
        note: "docs/upgrades.md#contracts-changed-since-100-rc1",
      },
    ]);
    expect(pasted(message(true))).toMatchObject([{ unreleased: true }]);
    // The entry as it is pasted, without its reason, is not enough.
    const tree = workingTree();
    const problems = problemsOf(file({ ...pasted(message(false))[0] }), baseline, tree);
    expect(problems).toEqual(['x "y": fails: why says too little']);
  });

  it("must each still be a break, except one of main only or one being fixed", () => {
    const found = ["metric a: is removed"];
    expect(noLongerBreaks(file(entry), found)).toEqual(["metric b: is removed"]);
    expect(noLongerBreaks(file({ ...entry, unreleased: true }), found)).toEqual([]);
    expect(
      noLongerBreaks(
        file({ ...entry, issue: "https://github.com/imapanda/libredi/issues/1" }),
        found,
      ),
    ).toEqual([]);
  });

  it("need a reason, a note that exists, and the release that is the baseline", () => {
    const tree = workingTree();
    expect(problemsOf(file(entry), baseline, tree)).toEqual([]);
    const problems = problemsOf(
      {
        since: "v0.1.0",
        accepted: [
          { ...entry, why: "because", unreleased: "yes" as never, issue: "#654" },
          { ...entry, breaks: ["metric d: is removed"], note: "docs/upgrades.md#no-such-heading" },
          { ...entry, breaks: ["metric d: is removed"], note: "docs/no-such-page.md#contracts" },
        ],
      },
      baseline,
      tree,
    );
    expect(problems).toEqual([
      `since is v0.1.0, and the baseline ${baseline.release}`,
      "metric a: is removed: why says too little",
      "metric a: is removed: unreleased is true, or absent",
      "metric a: is removed: issue is not the address of an issue",
      "metric d: is removed: there is no heading docs/upgrades.md#no-such-heading",
      "metric d: is removed: is accepted twice",
      "metric d: is removed: there is no heading docs/no-such-page.md#contracts",
    ]);
  });
});
