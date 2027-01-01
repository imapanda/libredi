import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * The last published release, which everything here compares with: its files are read from the Git
 * history of this repository, at the commit that baseline.json names, never copied by hand. The
 * commit, not only the tag: what the baseline is changes in a reviewed file.
 */

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export interface Baseline {
  readonly release: string;
  readonly commit: string;
  /** The number of its last migration of the database. */
  readonly lastMigration: number;
}

export const baseline: Baseline = JSON.parse(
  readFileSync(new URL("../baseline.json", import.meta.url), "utf8"),
);

/** Runs git in the repository. */
function git(...args: string[]): Buffer {
  return execFileSync("git", ["-C", ROOT, ...args], {
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Whether the history of this checkout has a commit: the checkout of the CI is shallow. */
function hasCommit(commit: string): boolean {
  try {
    git("cat-file", "-e", `${commit}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/** The files of one version of the repository. */
export interface Tree {
  /** What messages call it. */
  readonly name: string;
  /** Where its files are, with a `/` at the end. */
  readonly folder: string;
  /** The files it has, from its root, with `/` between folders. */
  readonly paths: readonly string[];
  has(path: string): boolean;
  text(path: string): string;
}

const tree = (name: string, folder: string, paths: readonly string[]): Tree => {
  const known = new Set(paths);
  return {
    name,
    folder,
    paths,
    has: (path) => known.has(path),
    text: (path) => readFileSync(join(folder, path), "utf8"),
  };
};

/** Writes the files of a commit into a temporary folder, which `remove` deletes. */
export function snapshot(name: string, commit: string): Tree & { readonly remove: () => void } {
  if (!hasCommit(commit)) {
    throw new Error(
      `the commit ${commit} (${name}) is not in this checkout: git fetch --no-tags --depth=1 origin ${commit}`,
    );
  }
  const folder = `${mkdtempSync(join(tmpdir(), "libredi-compatibility-"))}/`;
  const remove = () => rmSync(folder, { recursive: true, force: true });
  try {
    execFileSync("tar", ["-x", "-C", folder], { input: git("archive", "--format=tar", commit) });
    const paths = readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join("/"));
    return { ...tree(name, folder, paths), remove };
  } catch (error) {
    remove();
    throw error;
  }
}

/** The files of this checkout. Those that are not in Git yet count: a check comes before a commit. */
export function workingTree(): Tree {
  const listed = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    .toString("utf8")
    .split("\0");
  const deleted = new Set(git("ls-files", "-z", "--deleted").toString("utf8").split("\0"));
  return tree(
    "this checkout",
    ROOT,
    listed.filter((path) => path !== "" && !deleted.has(path)),
  );
}

/**
 * What a change is compared with besides the release: `main` as it was before it. In the CI, the
 * checkout of a pull request is its merge into `main`, and the one of a push is a squashed commit:
 * the first parent of both is `main` before the change. On a branch, the commit it left `main` at;
 * undefined where there is no `origin/main` to look at. The CI must have it: a comparison that is
 * skipped there would pass.
 */
export function commitBefore(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const commit = (...args: string[]) =>
    git(...args)
      .toString("utf8")
      .trim();
  if (env["GITHUB_ACTIONS"] === "true") {
    try {
      return commit("rev-parse", "--verify", "HEAD^1");
    } catch {
      throw new Error("main before this change is not in this checkout: fetch-depth must be 2");
    }
  }
  try {
    return commit("merge-base", "origin/main", "HEAD");
  } catch {
    return undefined;
  }
}
