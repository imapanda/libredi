import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { type Baseline, baseline, type Tree } from "./baseline.ts";

/*
 * accepted-breaks.yaml: the breaks that a person decided to make since the last release, each with
 * its reason and the note that tells the users what to do. A break that is not there fails the
 * tests, so a break always shows in a review.
 */

export interface AcceptedBreak {
  /** The breaks, as the tests write them. */
  readonly breaks: readonly string[];
  readonly why: string;
  /** Where the documentation tells the users, as `docs/upgrades.md#a-heading`; no user yet, no note. */
  readonly note?: string;
  /**
   * Something that no release has had yet: it breaks nobody but whoever runs `main`, and only the
   * comparison with `main` sees it.
   */
  readonly unreleased?: boolean;
  /** The issue of a break that is a defect: its fix needs no change here. */
  readonly issue?: string;
}

interface AcceptedBreaks {
  readonly since: string;
  readonly accepted: readonly AcceptedBreak[];
}

const file = parse(
  readFileSync(new URL("../accepted-breaks.yaml", import.meta.url), "utf8"),
) as AcceptedBreaks;
// `accepted:` with nothing under it, as just after a release.
export const acceptedBreaks: AcceptedBreaks = { ...file, accepted: file.accepted ?? [] };

/** A break that running something shows: what it is, and how it shows, for whoever must fix it. */
export interface Break {
  readonly what: string;
  readonly how?: string;
}

/** The breaks that nobody accepted, with what to do. */
export function notAccepted(
  breaks: readonly (Break | string)[],
  accepted: readonly AcceptedBreak[] = acceptedBreaks.accepted,
): string[] {
  const known = new Set(accepted.flatMap((entry) => entry.breaks));
  return breaks
    .map((one) => (typeof one === "string" ? { what: one } : one))
    .filter(({ what }) => !known.has(what))
    .map(({ what, how }: Break) => (how === undefined ? what : `${what}\n  ${how}`));
}

/** The slug GitHub gives to a heading. */
const slug = (heading: string): string =>
  heading
    .toLowerCase()
    .replace(/[`*]|\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s/g, "-");

/** The heading of the upgrade guide that lists what a user of the last release must change. */
const NOTES = slug(`Contracts changed since ${baseline.release.slice(1)}`);

/**
 * Fails with what to do when something breaks that nobody accepted: each break, how it shows, and
 * the entry to add when it is meant. `against` is who it breaks; `unreleased`, whether no release
 * had it.
 */
export function expectNoBreak(
  breaks: readonly (Break | string)[],
  against: string,
  unreleased = false,
  accepted: readonly AcceptedBreak[] = acceptedBreaks.accepted,
): void {
  const left = notAccepted(breaks, accepted);
  if (left.length === 0) return;
  const lines = left.map((one) => `      - ${JSON.stringify(one.split("\n")[0])}`);
  throw new Error(`This change breaks those who use ${against}:

${left.map((one) => `- ${one}`).join("\n")}

Make it compatible: an optional field, a second name beside the first, a new version of the format
(contracts/README.md, "Rules"). Or, if it is meant, add this to
packages/compatibility/accepted-breaks.yaml, with your reason${
    unreleased
      ? "; no release had it, so it needs no note"
      : ", and a row in the table of docs/upgrades.md\nthat tells the users what to do"
  }:

  - breaks:
${lines.join("\n")}
    why: >-
      <why it must change, in a sentence or two>
${unreleased ? "    unreleased: true" : `    note: docs/upgrades.md#${NOTES}`}
`);
}

/** What is wrong with the file itself, whatever breaks. */
export function problemsOf(file: AcceptedBreaks, release: Baseline, tree: Tree): string[] {
  const problems: string[] = [];
  if (file.since !== release.release) {
    problems.push(`since is ${file.since}, and the baseline ${release.release}`);
  }
  const seen = new Set<string>();
  for (const { breaks, why, note, unreleased, issue } of file.accepted) {
    const first = breaks[0] ?? "an entry without breaks";
    for (const one of breaks) {
      if (seen.has(one)) problems.push(`${one}: is accepted twice`);
      seen.add(one);
    }
    if (typeof why !== "string" || why.trim().length < 20 || why.startsWith("<")) {
      problems.push(`${first}: why says too little`);
    }
    if (unreleased !== undefined && unreleased !== true) {
      problems.push(`${first}: unreleased is true, or absent`);
    }
    if (issue !== undefined && !/^https:\/\/github\.com\/.+\/issues\/\d+$/.test(issue)) {
      problems.push(`${first}: issue is not the address of an issue`);
    }
    if (unreleased === true && note === undefined) continue;
    const [path = "", anchor = ""] = String(note).split("#");
    const headings = tree.has(path)
      ? [...tree.text(path).matchAll(/^#{1,6} (.+)$/gm)].map((match) => slug(match[1] as string))
      : [];
    if (!headings.includes(anchor)) problems.push(`${first}: there is no heading ${note}`);
  }
  return problems;
}

/** The accepted breaks that the comparison with the release no longer finds, to take out. */
export function noLongerBreaks(
  file: AcceptedBreaks,
  breaks: readonly (Break | string)[],
): string[] {
  const found = new Set(breaks.map((one) => (typeof one === "string" ? one : one.what)));
  return file.accepted
    .filter((entry) => entry.unreleased !== true && entry.issue === undefined)
    .flatMap((entry) => entry.breaks)
    .filter((one) => !found.has(one));
}
