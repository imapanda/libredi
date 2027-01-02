import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONNECTORS_FILES, connectorsCopy } from "./connectors.ts";
import { programsOf } from "./programs.ts";

/*
 * Makes a release the baseline (README.md, "Moving the baseline"):
 *
 *   pnpm --filter @libredi/compatibility capture <release> <checkout>
 *
 * The checkout is a folder at the commit of the release, with its dependencies installed. Writes
 * baseline.json, generated/programs.json and the files the connectors' test reads.
 */

const [release, checkout] = process.argv.slice(2);
if (
  release === undefined ||
  checkout === undefined ||
  !/^v\d+\.\d+\.\d+(-rc\.\d+)?$/.test(release)
) {
  console.error("Usage: pnpm --filter @libredi/compatibility capture <release> <checkout>");
  process.exit(2);
}
// pnpm runs a script in the folder of its package; the path is the one typed where pnpm was run.
const folder = `${resolve(process.env["INIT_CWD"] ?? process.cwd(), checkout)}/`;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" }).trim();

const commit = git("rev-parse", `${release}^{commit}`);
if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain") !== "") {
  console.error(`${folder} is not at ${release} (${commit}), or its files were changed`);
  process.exit(1);
}
const write = (name: string, content: unknown) =>
  writeFileSync(new URL(name, import.meta.url), `${JSON.stringify(content, null, 2)}\n`);

const programs = await programsOf(folder);
const sizes = [programs.tools.mcp, programs.tools["mcp-local"], programs.commands];
if (sizes.some((one) => Object.keys(one).length === 0)) {
  throw new Error("a server without tools, or a program without commands: they were not read");
}
mkdirSync(new URL("generated/", import.meta.url), { recursive: true });
write("generated/programs.json", programs);
for (const path of CONNECTORS_FILES) {
  const copy = connectorsCopy(path);
  mkdirSync(new URL(".", copy), { recursive: true });
  writeFileSync(copy, readFileSync(`${folder}${path}`));
}
// What the release stored was written on the schema of its migrations.
const migrations = readdirSync(`${folder}packages/db/migrations`).map((file) => parseInt(file, 10));
write("../baseline.json", {
  release,
  commit,
  lastMigration: Math.max(...migrations.filter(Number.isInteger)),
});
console.info(
  `${release}: ${Object.values(programs.tools).flatMap(Object.keys).length} tools, ${Object.keys(programs.commands).length} commands`,
);
