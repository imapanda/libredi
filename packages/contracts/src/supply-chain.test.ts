import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/*
 * What docs/threat-model.md says of the dependencies (#674): a version waits 7 days before it is
 * proposed or installed, so that one that was tampered with has time to be withdrawn, and no
 * package runs a script when it is installed.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const yaml = (path: string) => parse(readFileSync(join(root, path), "utf8"));
const DAYS = 7;

interface Update {
  "package-ecosystem": string;
  directory?: string;
  directories?: string[];
  cooldown?: Record<string, unknown>;
}

describe("the supply chain", () => {
  const { updates } = yaml(".github/dependabot.yml") as { updates: Update[] };

  it.each(
    updates.map((update) => [
      `${update["package-ecosystem"]} in ${update.directory ?? update.directories?.join(", ")}`,
      update,
    ]),
  )("waits 7 days before it proposes a version: %s", (_name, { cooldown }) => {
    expect(cooldown?.["default-days"]).toBeGreaterThanOrEqual(DAYS);
    // For every package, and not fewer for a kind of version: semver-patch-days and the others.
    expect(cooldown?.["include"]).toBeUndefined();
    expect(cooldown?.["exclude"]).toBeUndefined();
    for (const [kind, days] of Object.entries(cooldown ?? {})) {
      if (kind.endsWith("-days")) expect(days, kind).toBeGreaterThanOrEqual(DAYS);
    }
  });

  it("proposes the updates of each kind of dependency the repository has", () => {
    expect([...new Set(updates.map((update) => update["package-ecosystem"]))].sort()).toEqual(
      expect.arrayContaining(["docker", "github-actions", "gomod", "npm"]),
    );
  });

  const workspaces = ["pnpm-workspace.yaml", "site/pnpm-workspace.yaml"];

  it("knows every project that installs packages of npm", () => {
    const folders = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
      .map((entry) => `${entry.name}/pnpm-workspace.yaml`);
    const found = ["pnpm-workspace.yaml", ...folders].filter((path) =>
      existsSync(join(root, path)),
    );
    expect(found.sort()).toEqual([...workspaces].sort());
  });

  it.each(workspaces)("installs no version younger than 7 days, and runs no script: %s", (path) => {
    const settings = yaml(path) as Record<string, unknown>;
    expect(settings["minimumReleaseAge"]).toBeGreaterThanOrEqual(DAYS * 24 * 60);
    // A package left out of the wait is a decision of its own: it changes this test.
    expect(settings["minimumReleaseAgeExclude"]).toBeUndefined();
    expect(settings["dangerouslyAllowAllBuilds"]).toBeUndefined();
    expect(settings["onlyBuiltDependencies"]).toBeUndefined();
    const builds = Object.values((settings["allowBuilds"] ?? {}) as Record<string, unknown>);
    expect(builds.every((allowed) => allowed === false)).toBe(true);
  });

  it("is not told otherwise where packages are installed: images, workflows, manifests", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter((path) =>
        /(^|\/)(Dockerfile[^/]*|\.npmrc|package\.json)$|^\.github\/.*\.(ya?ml|sh)$/.test(path),
      );
    expect(tracked.length).toBeGreaterThan(20);
    const otherwise =
      /minimum[-_]?release[-_]?age|dangerously[-_]?allow|ignore[-_]?scripts["']?[=: ]+["']?false|only[-_]?built[-_]?dependencies|allow[-_]?builds/i;
    expect(
      tracked.filter((path) => otherwise.test(readFileSync(join(root, path), "utf8"))),
      "the wait and the scripts are settings of pnpm-workspace.yaml only",
    ).toEqual([]);
  });
});
