import { readFileSync } from "node:fs";
import type { NodeView } from "@libredi/edifact";
import { corpusRegistries } from "@libredi/edifact/testing/corpus-registry";
import { describe, expect, it } from "vitest";

/*
 * docs/directories.md says where the lines of each message are in the two directories, which a
 * mapping names in its paths. The numbers of the hand-written registries of the tests are those of
 * the directories (ADR 7), and every reference flow is tested against them.
 */

const page = readFileSync(new URL("../../../docs/directories.md", import.meta.url), "utf8");
const rows = [
  ...page.matchAll(/^\| ([A-Z]{6}) \| `([A-Z]{3})` \| `([\w.]+)` \| `([\w.]+)` \|$/gm),
].map(([, type, trigger, d96a, d01b]) => ({ type, trigger, d96a, d01b }));

/** The way to the first group that a segment opens: `SG16.SG33`. */
function groupOf(nodes: readonly NodeView[], trigger: string): string | undefined {
  for (const node of nodes) {
    if (node.kind !== "group") continue;
    if (node.trigger.tag === trigger) return node.id;
    const inner = groupOf(node.nodes ?? [], trigger);
    if (inner !== undefined) return `${node.id}.${inner}`;
  }
  return undefined;
}

describe("docs/directories.md", () => {
  it("has a row for every message with lines that the tests know", () => {
    const withLines = Object.entries(corpusRegistries[0]?.messages ?? {})
      .filter(([, { nodes }]) => ["LIN", "DOC", "GID"].some((tag) => groupOf(nodes, tag)))
      .map(([type]) => type);
    expect(rows.map(({ type }) => type).sort()).toEqual(withLines.sort());
  });

  it.each(rows)("gives the group of the lines of $type", ({ type, trigger, d96a, d01b }) => {
    const groups = corpusRegistries.map(({ messages }) =>
      groupOf(messages[type as string]?.nodes ?? [], trigger as string),
    );
    expect(groups).toEqual([d96a, d01b]);
  });
});
