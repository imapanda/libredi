/*
 * Writes the invoices of src/testing/broken.ts, which this package refuses, as UBL and CII all the
 * same, into <folder>/broken-ubl and <folder>/broken-cii, each named after the rule it breaks:
 * scripts/en16931-validate.sh checks that the official artefacts refuse each for that rule.
 *
 *   node scripts/write-broken.ts <folder>
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Invoice } from "@libredi/contracts/canonical/v1";
import { checkEn16931 } from "../src/check.ts";
import { writeCii } from "../src/cii.ts";
import { Problems } from "../src/model.ts";
import { BROKEN } from "../src/testing/broken.ts";
import { writeUbl } from "../src/ubl.ts";

const folder = process.argv[2];
if (folder === undefined) throw new Error("usage: write-broken.ts <folder>");
const example = new URL("../../../contracts/canonical/v1/examples/invoice.json", import.meta.url);
for (const syntax of ["ubl", "cii"]) mkdirSync(join(folder, `broken-${syntax}`));
let written = 0;
for (const [i, { base, change, rule, unofficial }] of BROKEN.entries()) {
  if (unofficial !== undefined) continue;
  const source = base === undefined ? example : new URL(`../fixtures/${base}`, import.meta.url);
  const invoice = JSON.parse(readFileSync(source, "utf8")) as Invoice;
  change(invoice);
  const totals = checkEn16931(invoice, new Problems());
  if (totals === undefined) throw new Error(`${rule}: an amount cannot be read`);
  const name = `${String(i).padStart(2, "0")}.${rule}.xml`;
  writeFileSync(join(folder, "broken-ubl", name), writeUbl(invoice, totals, {}));
  writeFileSync(join(folder, "broken-cii", name), writeCii(invoice, totals, {}));
  written++;
}
process.stdout.write(`${written} broken invoices written as UBL and CII to ${folder}\n`);
