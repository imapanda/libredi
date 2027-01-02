/*
 * Holds the codes that src/codes.ts accepts (countries, VAT prefixes, currencies, units) to the lists
 * of the official EN 16931 rules, read from the compiled Schematron: every code accepted here is in
 * them, and every country of them is accepted here. The lists are not copied into the repository. A
 * new Node.js, which brings the countries and currencies, is checked the same way.
 *
 *   node scripts/check-codes.ts <EN16931-UBL-validation.xslt>
 */
import { readFileSync } from "node:fs";
import { isCountry, isCurrency, KNOWN_UNITS, unitCode } from "../src/codes.ts";

const file = process.argv[2];
if (file === undefined) throw new Error("usage: check-codes.ts <EN16931-UBL-validation.xslt>");
const rules = readFileSync(file, "utf8");

/** The codes that a rule looks for in a text of codes between spaces. */
function listOf(rule: string): Set<string> {
  const at = rules.search(new RegExp(`id="${rule}"|name="id">${rule}<`));
  const before = rules.slice(0, at);
  const test = before.slice(before.lastIndexOf("<svrl:failed-assert"));
  const codes = /contains\( ?'( [^']+ )'/.exec(test)?.[1]?.trim().split(/\s+/) ?? [];
  if (at < 0 || codes.length < 100) throw new Error(`no list of codes found for ${rule}`);
  return new Set(codes);
}

const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const pairs = letters.flatMap((a) => letters.map((b) => a + b));
const countries = pairs.filter(isCountry);
const currencies = Intl.supportedValuesOf("currency").filter(isCurrency);
const units = KNOWN_UNITS.map((unit) => unitCode(unit) ?? unit);

const problems: string[] = [];
const within = (what: string, codes: readonly string[], rule: string) => {
  const official = listOf(rule);
  const unknown = codes.filter((code) => !official.has(code));
  if (unknown.length > 0) problems.push(`${what} accepted here and not by ${rule}: ${unknown}`);
  else process.stdout.write(`${codes.length} ${what}, all in ${rule} (${official.size} codes)\n`);
};
within("countries", countries, "BR-CL-14");
within("VAT prefixes", countries, "BR-CO-09");
within("currencies", currencies, "BR-CL-04");
within("units", units, "BR-CL-23");
// 1A, which stands for Kosovo there, is not two letters: the canonical invoice has no place for it.
const missing = [...listOf("BR-CL-14")].filter((code) => code !== "1A" && !isCountry(code));
if (missing.length > 0) problems.push(`countries of BR-CL-14 refused here: ${missing}`);
if (problems.length > 0) throw new Error(problems.join("\n"));
