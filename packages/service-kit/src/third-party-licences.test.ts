import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { allowed, thirdPartyLicences } from "./third-party-licences.ts";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "libredi-licences-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
/** A package in pnpm's store. */
const install = (name: string, manifest: object, files: Record<string, string> = {}) => {
  const folder = `node_modules/.pnpm/${name.replace("/", "+")}@1.2.3/node_modules/${name}`;
  write(`${folder}/package.json`, JSON.stringify({ name, version: "1.2.3", ...manifest }));
  for (const [file, text] of Object.entries(files)) write(`${folder}/${file}`, text);
  return folder;
};
const bundle = (sources: (string | null)[], script = "dist/main.js") => {
  write(script, "");
  write(`${script}.map`, JSON.stringify({ sources }));
};
const licences = (...folders: string[]) =>
  thirdPartyLicences((folders.length > 0 ? folders : ["dist"]).map((folder) => join(root, folder)));

describe("the licences of what a bundle holds", () => {
  it("gives the notices of each package whose code is in it, once, and of no other", () => {
    const a = install("a", { license: "MIT" }, { LICENSE: "Copyright (c) Ada\n\nMIT of a" });
    const b = install(
      "@scope/b",
      { license: "(Apache-2.0 OR GPL-3.0-only)" },
      { "LICENSE.md": "Apache of b", NOTICE: "Notice of b", "licenses.js": "a module of b" },
    );
    install("unused", { license: "MIT" }, { LICENSE: "MIT of unused" });
    bundle([`../${a}/index.js`, `../${a}/lib/x.js?commonjs-module`, "../src/main.ts", null]);
    bundle([`../../${b}/dist/index.js`], "dist/assets/worker.js");
    const text = licences();
    expect(text).toContain("holds code of these npm packages (2)");
    expect(text.indexOf("@scope/b 1.2.3 ((Apache-2.0 OR GPL-3.0-only))")).toBeGreaterThan(0);
    expect(text.match(/^a 1\.2\.3 \(MIT\)$/gm)).toHaveLength(1);
    expect(text).toContain("Copyright (c) Ada\n\nMIT of a");
    expect(text).toContain("Apache of b\n\nNotice of b");
    expect(text).not.toContain("unused");
    expect(text).not.toContain("a module of b");
  });

  it("writes the MIT licence with the author when the package forgot its file", () => {
    const a = install("a", { license: "MIT", author: { name: "Ada" } });
    bundle([`../${a}/index.js`]);
    expect(licences()).toMatch(
      /Copyright \(c\) Ada\n\nPermission is hereby granted, free of charge/,
    );
  });

  it("names the package that was installed, when it is a bundle of parts that are not here", () => {
    const a = install("@scope/a", { license: "MIT" }, { LICENSE: "MIT of a" });
    bundle([
      `../${dirname(a)}/internal/src/x.ts`,
      `../${dirname(a)}/../node_modules/.pnpm/c@1.0.5/node_modules/c/index.js`,
      // A source map whose paths climb out of the folder of the package.
      "../node_modules/.pnpm/@scope+a@1.2.3/src/y.ts",
    ]);
    expect(licences()).toContain("holds code of these npm packages (1)");
    expect(licences()).toContain("@scope/a 1.2.3 (MIT)");
  });

  it.each([
    ["a licence that is not allowed", { license: "GPL-2.0-only" }, { LICENSE: "x" }, "may ship"],
    ["no licence", {}, { LICENSE: "x" }, 'the licence "none"'],
    ["no licence file, and another than MIT", { license: "ISC" }, {}, "has no licence file"],
  ])("fails the build on %s", (_what, manifest, files, message) => {
    const a = install("a", manifest, files as Record<string, string>);
    bundle([`../${a}/index.js`]);
    expect(() => licences()).toThrow(message);
  });

  it("fails on a script without its source map, which would hide what it holds", () => {
    write("dist/style.css", "");
    expect(() => licences()).toThrow("holds no script");
    bundle(["../src/main.ts"]);
    write("dist/assets/worker.mjs", "");
    expect(() => licences()).toThrow("worker.mjs.map is missing");
  });

  it("takes the helpers of Rolldown without a source map, and reads the one they have", () => {
    const a = install("a", { license: "MIT" }, { LICENSE: "MIT of a" });
    const helpers = "dist/assets/rolldown-runtime-C_36Fl_j.js";
    bundle(["../src/main.ts"]);
    write(helpers, "");
    expect(licences()).toContain("holds no code of an npm package");
    bundle([`../../${a}/index.js`], helpers);
    expect(licences()).toContain("a 1.2.3 (MIT)");
    write("dist/assets/not-rolldown-runtime.js", "");
    expect(() => licences()).toThrow("not-rolldown-runtime.js.map is missing");
  });

  it.each(["LICENSE_MIT", "MIT-LICENSE.txt", "UNLICENSE", "licence.md", "COPYING"])(
    "ships the package's own file when it is named %s",
    (file) => {
      const a = install(
        "a",
        { license: "MIT", author: "Ada" },
        { [file]: "Copyright (c) 2010 Bo" },
      );
      bundle([`../${a}/index.js`]);
      expect(licences()).toContain("Copyright (c) 2010 Bo");
      expect(licences()).not.toContain("holds no licence file");
    },
  );

  it("says so when a bundle holds no package", () => {
    bundle(["../src/main.ts"]);
    expect(licences()).toContain("holds no code of an npm package");
  });

  it("reads SPDX expressions", () => {
    expect(allowed("(MIT OR GPL-2.0-only)")).toBe(true);
    expect(allowed("MIT AND BSD-3-Clause")).toBe(true);
    expect(allowed("MIT AND GPL-2.0-only")).toBe(false);
    expect(allowed("(MIT OR BSD-3-Clause) AND GPL-2.0-only")).toBe(false);
    expect(allowed("SEE LICENSE IN LICENSE")).toBe(false);
  });
});
