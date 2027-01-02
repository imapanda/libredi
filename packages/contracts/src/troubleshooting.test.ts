import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * docs/troubleshooting.md says what to do for every code that a running installation can put on a
 * message, a delivery, a file it did not take, or a connection test. Each family is read where the
 * code writes it: a new code needs its row, and a row whose code is gone is refused. The codes of the
 * EDIFACT validator have their own page and their own test (packages/edifact/src/issues.test.ts).
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
/** The source files of a folder, one text, tests left out. */
const sources = (folder: string) =>
  readdirSync(join(root, folder))
    .filter((name) => /\.(ts|go)$/.test(name) && !/(\.test\.ts|_test\.go)$/.test(name))
    .map((name) => read(`${folder}/${name}`))
    .join("\n");
/** What the first group of a pattern takes in a text. */
const codes = (text: string, pattern: RegExp) =>
  [...new Set([...text.matchAll(pattern)].map(([, code = ""]) => code))].sort();

const connectors = "services/connectors/internal";
/** What a server answers past what the connectors read, while they poll it or test it. */
const tooLong = codes(sources(`${connectors}/replies`), /^const Code = "([A-Z_]+)"/gm);
const FAMILIES: Record<string, { section: string; raised: string[] }> = {
  messages: {
    section: "A message that failed",
    raised: [
      ...codes(
        sources("services/worker/src/pipeline") + read("packages/edifact/src/parties.ts"),
        // In place, or by a constant of its own name.
        /(?:\bcode: |\bfail\(\s*|^const [A-Z_]+ = )"([A-Z_]+)"/gm,
      ),
      ...codes(read("services/worker/src/runtime/translator.ts"), /\?\? "([A-Z_]+)"/g),
    ],
  },
  deliveries: {
    section: "A delivery that failed",
    raised: codes(
      read(`${connectors}/service/result.go`) + read(`${connectors}/service/as2.go`),
      /resultError\{"([A-Z0-9_]+)"/g,
    ),
  },
  "files not taken": {
    section: "A file that never became a message",
    raised: [
      ...codes(
        sources(`${connectors}/remote`) +
          sources(`${connectors}/dropfolder`) +
          sources(`${connectors}/email`),
        /(?:\bcode(?:, \w+)? :?= |\bRefused\w+ += |Code\(\) string \{ return |\bunreadable\{)"([A-Z_]+)"/g,
      ),
      // What the api answers the connectors, by its code in their log.
      ...codes(sources(`${connectors}/intake`), /\breturn "([A-Z_]+)"/g),
      ...tooLong,
    ],
  },
  "connection tests": {
    section: "The connection test of an endpoint",
    raised: [
      ...codes(read(`${connectors}/conntest/conntest.go`), /^\t"([A-Z_]+)": +"/gm),
      ...tooLong,
    ],
  },
};

const page = read("docs/troubleshooting.md");
/** The first cells of the tables of a section. */
function rows(section: string): string {
  const text = new RegExp(`^## ${section}\\n([\\s\\S]*?)(?=^## )`, "m").exec(page)?.[1] ?? "";
  return [...text.matchAll(/^\| (.*?) \|/gm)].map(([, cell]) => cell).join("\n");
}
/** A delivery that fails for good gives its code to the message, whose row is in its own section. */
const ELSEWHERE = new Set(["DELIVERY_FAILED"]);

describe.each(Object.entries(FAMILIES))("the codes of %s", (_, { section, raised }) => {
  const documented = codes(rows(section), /`([A-Z][A-Z0-9_]{4,})`/g);

  it("are found in the code", () => {
    expect(raised.length).toBeGreaterThan(4);
  });

  it(`each have a row in "${section}"`, () => {
    const missing = raised.filter((code) => !documented.includes(code) && !ELSEWHERE.has(code));
    expect(missing, `codes without a row in docs/troubleshooting.md, "${section}"`).toEqual([]);
  });

  it("are the only ones of their rows", () => {
    const known = new Set([...raised, ...ELSEWHERE]);
    expect(documented.filter((code) => !known.has(code))).toEqual([]);
  });
});
