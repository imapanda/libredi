import { describe, expect, it } from "vitest";
import { noLongerBreaks, notAccepted, problemsOf } from "./accepted.ts";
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
