import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadFormat, readFiles, renderFiles } from "./formats.ts";
import { bytes, text } from "./test-support.ts";

// The examples of docs/erp-files.md: a file, its description and the documents it gives.
const guide = readFileSync(
  fileURLToPath(new URL("../../../docs/erp-files.md", import.meta.url)),
  "utf8",
);

/** The blocks of code of a section, in order, without the ones of the shell. */
const sections = guide.split(/^## /m).flatMap((section) => {
  const blocks = [...section.matchAll(/^```(\w+)\n([\s\S]*?)^```$/gm)].map(
    ([, language, content]) => ({
      language: language as string,
      content: content as string,
    }),
  );
  const [file, description, documents] = blocks;
  return blocks.length === 3 && file && description && documents
    ? [{ title: section.split("\n")[0] as string, file, description, documents }]
    : [];
});

describe("docs/erp-files.md", () => {
  it("has an example for each kind of file", () => {
    expect(sections.map(({ title }) => title)).toEqual([
      "CSV",
      "Fixed width",
      "XML",
      "JSON and JSON Lines",
    ]);
  });

  it.each(sections.map((section) => [section.title, section] as const))(
    "%s: the file gives the documents, and the documents the file",
    (_title, { file, description, documents }) => {
      expect([description.language, documents.language]).toEqual(["yaml", "json"]);
      const format = loadFormat(parse(description.content));
      const name = "files" in format ? (format.files[0]?.name as string) : "sample";
      const expected = JSON.parse(documents.content);
      expect(readFiles(format, { [name]: bytes(file.content) })).toEqual(expected);
      const [written] = renderFiles(format, expected, name);
      // The CSV example leaves out a column of the export, which is not written.
      const same = name === "invoices.csv" ? withoutColumn(file.content, 4) : file.content;
      expect(text(written?.bytes ?? new Uint8Array())).toBe(same);
    },
  );
});

/** A CSV text without one of its columns, whose values hold no separator. */
const withoutColumn = (content: string, place: number): string =>
  content
    .split("\n")
    .map((line) =>
      (line.match(/"[^"]*"|[^;]+|(?<=;)(?=;)/g) ?? []).filter((_, i) => i !== place).join(";"),
    )
    .join("\n");
