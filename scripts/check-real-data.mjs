#!/usr/bin/env node
// Fails when what looks like real partner data is in Git: a file of the shadow pilot (docs/pilot.md:
// its folders, its pilot file, its reports, its log of differences), an EDIFACT segment that names
// a party that is not fictitious, or a file nobody can read here (an archive, an office document).
// The parties of this repository have numbers of the GS1 prefix 952, which is for examples: another
// number of 8 digits or more, a GLN, a DUNS, a SIREN or a SIRET, is taken for a real one.
//
//   scripts/check-real-data.mjs            the files Git tracks (CI, on every pull request)
//   scripts/check-real-data.mjs --staged   the files of the next commit, as it will have them; also
//                                          as a pre-commit hook:
//                                          ln -s ../../scripts/check-real-data.mjs .git/hooks/pre-commit
//
// Exit status: 0 when it finds nothing, 1 when it does, 2 when it could not look: never 0 for a file
// it did not read. It names the files, and nothing of what they hold, as its output is public in CI.
//
// It is the last guard, not the first, and sees the obvious only: not the ERP files (a CSV of real
// names and prices looks like any other), not a party that has a name and no number, not what a
// submodule or the target of a link holds. Real data stays outside any checkout, and `libredi pilot`
// refuses to run in one.
import { spawnSync } from "node:child_process";
import { basename } from "node:path";

const args = process.argv.slice(2);
// As a hook, Git runs it by the name of the hook.
const staged = args[0] === "--staged" || basename(process.argv[1] ?? "") === "pre-commit";
if (args.length > 1 || (args.length === 1 && args[0] !== "--staged")) {
  process.stderr.write("Usage: scripts/check-real-data.mjs [--staged]\n");
  process.exit(2);
}

/** Runs Git, or stops: a check that could not look must not pass. */
function git(gitArgs, input) {
  const run = spawnSync("git", gitArgs, { input, maxBuffer: 2 ** 31 - 1 });
  if (run.error || run.status !== 0) {
    const why = run.error?.message ?? run.stderr.toString().trim();
    process.stderr.write(`check-real-data: git ${gitArgs[0]} failed: ${why}\n`);
    process.exit(2);
  }
  return run.stdout;
}

// Each file, by its name as bytes of Git (separated by NUL: a name can hold anything else), with the
// object of its content in the index, which is what is committed, whatever the folder has.
const files = [];
if (staged) {
  const fields = git([
    "diff",
    "--cached",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--diff-filter=ACMT",
  ])
    .toString("latin1")
    .split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , sha] = fields[i].split(" ");
    files.push({ mode, sha, name: fields[i + 1] });
  }
} else {
  for (const entry of git(["ls-files", "-s", "-z"]).toString("latin1").split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    const [mode, sha] = entry.slice(0, tab).split(" ");
    files.push({ mode, sha, name: entry.slice(tab + 1) });
  }
}

/** Names that the pilot gives its files, whatever the folder they are in. */
const PILOT_NAMES = [
  /(^|\/)(inbound|theirs|to-partners|shadow)\//i,
  /(^|\/)pilot\.ya?ml$/i,
  /(^|\/)differences\.(ya?ml|json)$/i,
  /(^|\/)reports\/(end|[0-9]{4}-[0-9]{2}-[0-9]{2})\//i,
  /(^|\/)[0-9]{4}-[0-9]{2}-[0-9]{2}\/summary\.(md|json)$/i,
  /(^|\/)(outside\.md|cron\.log)$/i,
];
/** What cannot be read here, and has no place in this repository. */
const CLOSED = /\.(7z|bz2|docx?|eml|gz|mbox|msg|ods|pcap|pdf|rar|tar|tgz|xlsx?|xz|zip|zst)$/i;

/** The elements of a segment that hold a party: by their place after the tag. */
const PARTY = { UNB: [1, 2], UNG: [1, 2], UCI: [1, 2], NAD: undefined };
/** A number for examples, or a date (20301015, with the hour or not). */
const HARMLESS =
  /^(0{0,2}952|3952|0000000|20[0-9]{2}(0[1-9]|1[0-2])([0-2][0-9]|3[01])([0-2][0-9][0-5][0-9])?$)/;

/** Whether a text names a party by a number that is not fictitious: in a segment, or as a GLN. */
function namesParty(text) {
  for (const [, number] of text.matchAll(/gln["'\]]{0,3}\s?[:=]\s?["']?([0-9]{13})(?![0-9])/gi)) {
    if (!HARMLESS.test(number)) return true;
  }
  // The separator is one that an interchange may have, and not the punctuation of a program; the
  // segment ends at its terminator, or at the quote of a program whose text holds a piece of one.
  for (const [, tag, separator, rest] of text.matchAll(
    /(UNB|UNG|UCI|NAD)([+*|~^#%!$&/=])([^'"`]{0,1000})/g,
  )) {
    const elements = rest.split(separator);
    const places = PARTY[tag];
    const parties = places === undefined ? elements.slice(1) : places.map((i) => elements[i] ?? "");
    for (const party of parties) {
      for (const [number] of party.matchAll(/(?<![0-9A-Za-z])[0-9]{8,18}(?![0-9A-Za-z])/g)) {
        if (!HARMLESS.test(number)) return true;
      }
    }
  }
  return false;
}

const found = [];
const contents = new Map();
for (const file of files) {
  if (PILOT_NAMES.some((name) => name.test(file.name)) || CLOSED.test(file.name)) found.push(file);
  // A submodule (160000) has no content here.
  else if (file.mode !== "160000") {
    const same = contents.get(file.sha);
    if (same === undefined) contents.set(file.sha, [file]);
    else same.push(file);
  }
}
if (contents.size > 0) {
  const objects = git(["cat-file", "--batch"], `${[...contents.keys()].join("\n")}\n`);
  let at = 0;
  for (const [sha, same] of contents) {
    const end = objects.indexOf(0x0a, at);
    const [object, type, size] = objects.toString("latin1", at, end).split(" ");
    if (object !== sha || type !== "blob") {
      process.stderr.write("check-real-data: git cat-file did not give a file it was asked for\n");
      process.exit(2);
    }
    const start = end + 1;
    at = start + Number(size) + 1;
    // As bytes, whatever Git takes the file for. Without the NULs, UTF-16 reads as the ASCII it
    // holds; without the line breaks, a segment cut in lines is whole.
    const text = objects.toString("latin1", start, at - 1).replaceAll(/[\0\r\n]+/g, "");
    if (namesParty(text)) found.push(...same);
  }
}

if (found.length > 0) {
  // A name can hold what acts on a terminal or on the log of CI.
  const shown = found.map(({ name }) =>
    Buffer.from(name, "latin1")
      .toString()
      .replaceAll(/[\p{C}\p{Zl}\p{Zp}]/gu, "?"),
  );
  process.stderr.write(
    `${[
      "These files look like real partner data, or cannot be read here. Real data never goes in Git (docs/pilot-runbook.md#real-data-stays-off-github):",
      ...shown.sort().map((name) => `  ${name}`),
      staged
        ? "Nothing was committed. Take them out of the commit: git restore --staged <file>"
        : "If they are real, tell the maintainers in private at once (SECURITY.md): a later commit does not take them out of the history.",
      "A fictitious party has a number of the GS1 prefix 952.",
    ].join("\n")}\n`,
  );
  process.exit(1);
}
if (!staged)
  process.stdout.write("No file of a pilot and no real party in an EDIFACT segment is tracked.\n");
