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
  cooldown?: Record<string, number>;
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
    // Nor fewer for a kind of version: semver-patch-days and the others.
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
});
