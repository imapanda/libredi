/*
 * The `#123` of the docs, as links. On GitHub, `#123` in a page of the repository is a link to the
 * issue or pull request of that number; on the site it would be plain text, so this makes the
 * link. GitHub sends `/issues/123` to the pull request when 123 is one.
 */

/** The repository of the project: where the references and the links to code point. */
export const REPOSITORY = "https://github.com/imapanda/libredi";

/**
 * What a line holds that must stay as it is, then what to link. The first alternatives match what
 * is left alone: inline code, an existing link or image (its text and its target), an autolink or
 * an HTML tag, a bare URL. The last one is a reference: `#` and up to six digits, not glued to a
 * word (`C#12`), a path or a URL (`a/b#12`), an HTML entity (`&#12;`) or another `#`.
 */
const REFERENCES = new RegExp(
  [
    "(`+)(?:(?!\\1).)+?\\1",
    "!?\\[[^\\]]*\\]\\([^)]*\\)",
    "<[^>]+>",
    "https?://[^\\s)>\\]]+",
    "(?<![\\w&/#])#(\\d{1,6})\\b",
  ].join("|"),
  "g",
);

/** A line of Markdown outside fenced code, with its references linked to GitHub. */
export function linkReferences(line: string): string {
  return line.replace(REFERENCES, (all: string, _ticks: string | undefined, number?: string) =>
    number === undefined ? all : `[#${number}](${REPOSITORY}/issues/${number})`,
  );
}
