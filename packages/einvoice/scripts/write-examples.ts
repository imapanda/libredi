/*
 * Writes the UBL and CII of every fixture (and of the canonical invoice example of the contract),
 * and of every case of `cases/` with its format, into <folder>/ubl and <folder>/cii, for
 * scripts/en16931-validate.sh to check against the EN 16931 validation artefacts.
 *
 *   node scripts/write-examples.ts <folder>
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadEInvoiceFormat, toCii, toUbl, writeEInvoice } from "../src/index.ts";

const folder = process.argv[2];
if (folder === undefined) throw new Error("usage: write-examples.ts <folder>");
const fixtures = new URL("../fixtures/", import.meta.url);
const sources = new Map<string, string>([
  [
    "contract-example",
    new URL("../../../contracts/canonical/v1/examples/invoice.json", import.meta.url).pathname,
  ],
  ...readdirSync(fixtures)
    .filter((name) => name.endsWith(".json"))
    .map((name): [string, string] => [name.slice(0, -5), new URL(name, fixtures).pathname]),
]);
for (const syntax of ["ubl", "cii"]) mkdirSync(join(folder, syntax), { recursive: true });
for (const [name, path] of sources) {
  const invoice = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(join(folder, "ubl", `${name}.xml`), toUbl(invoice));
  writeFileSync(join(folder, "cii", `${name}.xml`), toCii(invoice));
}
const cases = new URL("../cases/", import.meta.url);
for (const name of readdirSync(cases)) {
  const { format, document } = JSON.parse(readFileSync(new URL(name, cases), "utf8"));
  for (const syntax of ["ubl", "cii"]) {
    const { bytes } = writeEInvoice(loadEInvoiceFormat({ ...format, syntax }), document);
    writeFileSync(join(folder, syntax, name.replace(/\.json$/, ".xml")), bytes);
  }
  sources.set(name, name);
}
process.stdout.write(`${sources.size} invoices written as UBL and CII to ${folder}\n`);
