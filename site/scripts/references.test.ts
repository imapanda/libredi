// Run by `pnpm test`: node --test "scripts/*.test.ts"
import assert from "node:assert/strict";
import { test } from "node:test";
import { linkReferences, REPOSITORY } from "./references.ts";

const link = (number: number) => `[#${number}](${REPOSITORY}/issues/${number})`;

test("links a reference in prose, in a list of references and at the start of a line", () => {
  assert.equal(linkReferences("Alerts (#329) are sent."), `Alerts (${link(329)}) are sent.`);
  assert.equal(
    linkReferences("The pipeline is in review (#316, #319)."),
    `The pipeline is in review (${link(316)}, ${link(319)}).`,
  );
  assert.equal(linkReferences("#277 (in review)"), `${link(277)} (in review)`);
  assert.equal(linkReferences("| a | #264 |"), `| a | ${link(264)} |`);
  assert.equal(linkReferences("## Fix #12"), `## Fix ${link(12)}`);
});

test("leaves inline code alone, whatever its number of backticks", () => {
  assert.equal(
    linkReferences("the file `#12` and ``a `#13` b``"),
    "the file `#12` and ``a `#13` b``",
  );
  assert.equal(linkReferences("`#12` then #13"), `\`#12\` then ${link(13)}`);
});

test("leaves existing links and images alone, in their text and their target", () => {
  const same = [
    `[#34](${REPOSITORY}/issues/34)`,
    "[see #12](other.md)",
    "[the third section](#3-the-third-section)",
    "![badge #12](https://example.com/badge.svg)",
    "[![CI](https://example.com/ci.svg)](https://example.com/#12)",
  ];
  for (const line of same) assert.equal(linkReferences(line), line);
  assert.equal(linkReferences("[a](b.md) #12"), `[a](b.md) ${link(12)}`);
});

test("leaves URLs and HTML alone", () => {
  const same = [
    "https://example.com/page#12",
    "<https://example.com/#12>",
    '<a href="#12" title="#13">text</a>',
    "see https://example.com/a#12, then",
  ];
  for (const line of same) assert.equal(linkReferences(line), line);
});

test("does not take for a reference what is not one", () => {
  const same = [
    "C#12",
    "a/b#12",
    "&#12; and &#x1F;",
    "##12",
    "#12abc",
    "#1234567",
    "#abc",
    "# Title",
    "colour #ff0000",
    "no number #",
  ];
  for (const line of same) assert.equal(linkReferences(line), line);
});
