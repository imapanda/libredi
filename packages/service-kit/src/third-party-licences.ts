import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/*
 * Writes THIRD_PARTY_LICENSES.txt next to a bundle: the copyright notices and licences of the npm
 * packages it holds, which MIT, BSD, ISC and Apache-2.0 ask to go with every copy (#649). A build
 * step of the services and of the console, never part of what runs:
 *
 *   node third-party-licences.ts <folder of the bundle> [<other folder>...]
 *
 * The source maps of the bundle name every file whose code is in it, workers included, so the list
 * is what is shipped, not what is installed. The build fails on a licence that is not in ALLOWED:
 * a dependency, or its update, cannot bring one in that AGPL-3.0 does not accept.
 *
 * What source maps do not show is not listed: the style sheet of a package (none is bundled today),
 * and the few lines of helpers that esbuild, Vite and Rolldown, all MIT, add to what they write.
 */

/** Licences whose code may be part of an AGPL-3.0 program. Add one only after reading it. */
const ALLOWED = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "Unlicense",
]);

interface Package {
  readonly name: string;
  readonly version: string;
  readonly licence: string;
  readonly homepage: string;
  /** The files of its licence and notices, whole; or, without any, what stands for them. */
  readonly texts: readonly string[];
}

/**
 * Whether an SPDX expression can be met with allowed licences: one of an OR, all of an AND. Where
 * both are mixed, every licence must be allowed: read the expression before you widen this.
 */
export function allowed(licence: string): boolean {
  const names = licence.replace(/[()]/g, " ").split(/\s(?:OR|AND)\s/);
  const ok = (name: string) => ALLOWED.has(name.trim());
  return licence.includes(" OR ") && !licence.includes(" AND ") ? names.some(ok) : names.every(ok);
}

/**
 * The folder of the package a file belongs to, or undefined for a file of Libredi. A package that is
 * itself a bundle names in its source maps folders of the machine that built it, which do not exist
 * here: the file then belongs to that package, the one pnpm installed.
 */
export function packageFolder(file: string): string | undefined {
  const folder = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(file)?.[0];
  if (folder === undefined || existsSync(join(folder, "package.json"))) return folder;
  const installed = /^(.*?\/\.pnpm\/(@?[^@/]+)@[^/]+)\//.exec(file);
  const name = installed?.[2]?.replace("+", "/");
  return name === undefined ? folder : join(installed?.[1] ?? "", "node_modules", name);
}

/**
 * The file in which Rolldown, the bundler of Vite, puts its helpers when several scripts of a bundle
 * use them. It has no source map when it holds nothing else; with one, it is read as the others.
 */
const ROLLDOWN_HELPERS = /(?:^|[/\\])rolldown-runtime-[^/\\]+\.js\.map$/;

/** The files whose code is in the bundles of a folder, from their source maps. */
function bundledFiles(folder: string): string[] {
  const scripts = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) =>
    /\.[cm]?js$/.test(name),
  );
  if (scripts.length === 0) throw new Error(`${folder} holds no script: build it first`);
  const maps = scripts
    .map((name) => join(folder, `${name}.map`))
    .filter((map) => existsSync(map) || !ROLLDOWN_HELPERS.test(map));
  const without = maps.find((map) => !existsSync(map));
  if (without !== undefined) throw new Error(`${without} is missing: build with source maps`);
  return maps.flatMap((map) => {
    const { sources } = JSON.parse(readFileSync(map, "utf8")) as { sources: (string | null)[] };
    return sources
      .filter((source) => source !== null)
      .map((source) => resolve(dirname(map), source.replace(/\?.*$/, "")));
  });
}

function readPackage(folder: string): Package {
  const path = join(folder, "package.json");
  if (!existsSync(path)) throw new Error(`${folder} is in the bundle, and has no package.json`);
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const name = String(manifest["name"]);
  const licence = String(manifest["license"] ?? "none");
  if (!allowed(licence)) {
    throw new Error(`${name}: the licence "${licence}" is not one that Libredi may ship`);
  }
  const texts = readdirSync(folder)
    .filter(
      (file) => /licen[cs]e|copying|copyright|notice/i.test(file) && !/\.[cm]?[jt]s/.test(file),
    )
    .sort()
    .map((file) => readFileSync(join(folder, file), "utf8").trim());
  return {
    name,
    version: String(manifest["version"]),
    licence,
    homepage: `https://www.npmjs.com/package/${name}`,
    texts: texts.length > 0 ? texts : [withoutFile(name, licence, manifest["author"])],
  };
}

/** Some packages declare the MIT licence and forget its file: its text, with their author. */
function withoutFile(name: string, licence: string, author: unknown): string {
  const holder =
    typeof author === "string" ? author : (author as { name?: string } | undefined)?.name;
  if (licence !== "MIT") {
    throw new Error(`${name} has no licence file, and declares ${licence}: say here what to write`);
  }
  return `(The package holds no licence file, and declares the MIT licence.)

Copyright (c) ${holder ?? `the authors of ${name}`}

${MIT}`;
}

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial
portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/** The text of THIRD_PARTY_LICENSES.txt for the bundles of these folders. */
export function thirdPartyLicences(folders: readonly string[]): string {
  const roots = new Set<string>();
  for (const file of folders.flatMap(bundledFiles)) {
    const folder = packageFolder(file);
    if (folder !== undefined) roots.add(folder);
  }
  const packages = [...roots]
    .map(readPackage)
    .sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, "en"));
  const rule = "=".repeat(80);
  return [
    "Libredi is free software under the GNU Affero General Public License, version 3 only:",
    "https://github.com/imapanda/libredi/blob/main/LICENSE",
    "",
    packages.length === 0
      ? "This program holds no code of an npm package."
      : `This program holds code of these npm packages (${packages.length}), each under its own licence.`,
    ...packages.flatMap((found) => [
      "",
      rule,
      `${found.name} ${found.version} (${found.licence})`,
      found.homepage,
      rule,
      "",
      found.texts.join("\n\n"),
    ]),
    "",
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const folders = process.argv.slice(2);
  const [first] = folders;
  if (first === undefined) throw new Error("usage: third-party-licences.ts <folder> [<folder>...]");
  writeFileSync(join(first, "THIRD_PARTY_LICENSES.txt"), thirdPartyLicences(folders));
}
