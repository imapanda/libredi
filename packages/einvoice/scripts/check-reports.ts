/*
 * Reads the SVRL reports of the EN 16931 validation (one per invoice and syntax) and fails if any
 * rule flagged `fatal` failed; warnings are listed. A report that fired no rule fails too: the
 * validation did not run on that file; so does an invoice without its report, and a syntax without
 * any invoice.
 *
 *   node scripts/check-reports.ts <folder>
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const folder = process.argv[2];
if (folder === undefined) throw new Error("usage: check-reports.ts <folder>");
/** The random invoices that write-random.ts wrote, by syntax. */
const expected = JSON.parse(readFileSync(join(folder, "random.json"), "utf8"));
let fatal = 0;
let checked = 0;
const lines: string[] = [];
for (const syntax of ["ubl", "cii"]) {
  const names = readdirSync(join(folder, syntax));
  const missing = names.filter(
    (name) => name.endsWith(".xml") && !names.includes(name.replace(/\.xml$/, ".svrl")),
  );
  for (const name of missing) lines.push(`| ${syntax} | ${name} |  | fatal: no report |  |`);
  if (!names.some((name) => name.endsWith(".xml"))) missing.push("any invoice");
  fatal += missing.length;
  let random = 0;
  const found = names.filter((name) => /^random-.*\.svrl$/.test(name)).length;
  if (found === 0 || found !== expected[syntax]) {
    fatal++;
    lines.push(
      `| ${syntax.toUpperCase()} | random invoices |  | fatal: ${found} reports for ${expected[syntax]} |  |`,
    );
  }
  for (const name of readdirSync(join(folder, syntax))
    .filter((file) => file.endsWith(".svrl"))
    .sort()) {
    const report = readFileSync(join(folder, syntax, name), "utf8");
    checked++;
    const fired = (report.match(/<svrl:fired-rule/g) ?? []).length;
    const failures = [
      ...report.matchAll(/<svrl:failed-assert([^>]*)>([\s\S]*?)<\/svrl:failed-assert>/g),
    ].map((match) => ({
      id: /\bid="([^"]+)"/.exec(match[1] as string)?.[1] ?? "?",
      flag: /\bflag="([^"]+)"/.exec(match[1] as string)?.[1] ?? "fatal",
      text: (/<svrl:text>([\s\S]*?)<\/svrl:text>/.exec(match[2] as string)?.[1] ?? "")
        .replace(/\s+/g, " ")
        .trim(),
    }));
    const errors = failures.filter((failure) => failure.flag === "fatal");
    fatal += errors.length + (fired === 0 ? 1 : 0);
    // The random invoices are one row for all, unless a rule fails.
    if (name.startsWith("random-") && failures.length === 0 && fired > 0) {
      random++;
      continue;
    }
    lines.push(
      `| ${syntax.toUpperCase()} | ${name.replace(/\.svrl$/, "")} | ${fired} | ${errors.length} | ${failures.length - errors.length} |`,
    );
    for (const failure of failures)
      lines.push(`|  |  |  | ${failure.flag} | ${failure.id}: ${failure.text.slice(0, 200)} |`);
    if (fired === 0) lines.push("|  |  |  | fatal | no rule fired: the validation did not run |");
  }
  if (random > 0) lines.push(`| ${syntax.toUpperCase()} | ${random} random invoices |  | 0 | 0 |`);
}
// The invoices that break one rule each, on purpose: their report must fail that rule.
let broken = 0;
for (const syntax of ["ubl", "cii"]) {
  const names = readdirSync(join(folder, `broken-${syntax}`));
  for (const name of names.filter((file) => file.endsWith(".xml"))) {
    const rule = name.replace(/^\d+\.|\.xml$/g, "");
    const file = join(folder, `broken-${syntax}`, name.replace(/\.xml$/, ".svrl"));
    const ids = [
      ...readFileSync(file, "utf8").matchAll(/<svrl:failed-assert[^>]*\bid="([^"]+)"/g),
    ].map((match) => match[1]);
    broken++;
    if (ids.includes(rule)) continue;
    fatal++;
    lines.push(
      `| ${syntax.toUpperCase()} | ${name} |  | fatal: breaks ${rule}, and the artefacts say ${ids.join(", ") || "nothing"} |  |`,
    );
  }
}
if (broken === 0) fatal++;
const report = [
  "## EN 16931 validation",
  "",
  "| Syntax | Invoice | Rules fired | Errors | Warnings |",
  "| --- | --- | --- | --- | --- |",
  ...lines,
  "",
  `${checked} reports, ${fatal} errors. ${broken} invoices broken on purpose, each refused for its rule unless listed above.`,
  "",
].join("\n");
process.stdout.write(report);
if (process.env["GITHUB_STEP_SUMMARY"]) {
  const { appendFileSync } = await import("node:fs");
  appendFileSync(process.env["GITHUB_STEP_SUMMARY"], report);
}
process.exitCode = fatal > 0 || checked === 0 ? 1 : 0;
