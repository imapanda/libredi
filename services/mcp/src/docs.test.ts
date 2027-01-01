import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Assistant, startInstance, type TestInstance } from "./testing.ts";
import { ERRORS } from "./tool.ts";

/*
 * docs/mcp-remote.md names the tools and their arguments as the server gives them to an assistant.
 * LIBREDI_UPDATE_DOCS=1 rewrites its table.
 */

const DOC = fileURLToPath(new URL("../../../docs/mcp-remote.md", import.meta.url));

let instance: TestInstance;
let assistant: Assistant;
beforeAll(async () => {
  instance = await startInstance();
  assistant = await instance.connect(await instance.api.token("viewer"));
});
afterAll(async () => instance?.close());

/** The table of the tools: what each does, in a few words, and its arguments. */
async function table(): Promise<string> {
  const { tools } = await assistant.client.listTools();
  return [
    "| Tool | What it does | Arguments |",
    "| --- | --- | --- |",
    ...tools.map((tool) => {
      const required = tool.inputSchema.required ?? [];
      const names = Object.keys(tool.inputSchema.properties ?? {});
      const shown = [
        ...names.filter((name) => required.includes(name)).map((name) => `**\`${name}\`**`),
        ...names.filter((name) => !required.includes(name)).map((name) => `\`${name}\``),
      ];
      return `| \`${tool.name}\` | ${tool.title} | ${shown.length === 0 ? "None" : shown.join(", ")} |`;
    }),
  ].join("\n");
}

/** The codes of the errors, and what each means. */
const errors = () =>
  [
    "| Code | Meaning |",
    "| --- | --- |",
    ...Object.entries(ERRORS).map(([code, meaning]) => `| \`${code}\` | ${meaning} |`),
  ].join("\n");

describe("docs/mcp-remote.md", () => {
  it.each([
    ["mcp-tools", table],
    ["mcp-errors", async () => errors()],
  ])("has the table %s as the server gives it", async (name, written) => {
    const [start, end] = [
      `<!-- ${name}: written by services/mcp/src/docs.test.ts -->`,
      `<!-- ${name} end -->`,
    ];
    const page = readFileSync(DOC, "utf8");
    const [from, to] = [page.indexOf(start), page.indexOf(end)];
    expect(from, start).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const text = `${page.slice(0, from + start.length)}\n\n${await written()}\n\n${page.slice(to)}`;
    if (process.env["LIBREDI_UPDATE_DOCS"] === "1") writeFileSync(DOC, text);
    expect(
      readFileSync(DOC, "utf8"),
      "docs/mcp-remote.md is out of date: LIBREDI_UPDATE_DOCS=1 pnpm --filter @libredi/mcp exec vitest run src/docs.test.ts",
    ).toBe(text);
  });
});
