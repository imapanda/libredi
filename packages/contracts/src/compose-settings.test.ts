// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are Compose variables, not templates
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * A setting of .env reaches a service only when compose.yaml passes it (#675, #716): one that the
 * docs name and Compose forgets does nothing, without a word.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const names = (text: string, pattern: RegExp): Set<string> =>
  new Set([...text.matchAll(pattern)].map(([, name = ""]) => name));

const tracked = (...patterns: string[]): string[] =>
  execFileSync("git", ["ls-files", "-z", ...patterns], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((path) => path !== "");

/** The variables that the Compose files take from .env, those of the overlays included. */
const passed = names(tracked("compose*.yaml").map(read).join("\n"), /\$\{([A-Z][A-Z0-9_]*)/g);
/** Those that the code of the services reads. */
const sources = tracked("services/*.ts", "services/*.go", "packages/service-kit/src/*.ts")
  .filter((path) => !/(\.test\.ts|_test\.go)$/.test(path))
  .map(read)
  .join("\n");
const readByServices = names(sources, /"([A-Z][A-Z0-9_]{3,})"/g);

/** Settings of a service that an operator does not give through .env, and why. */
const ELSEWHERE: Readonly<Record<string, string>> = {
  METRICS_PORT: "set by compose.monitoring.yaml, for Prometheus",
  LOG_LEVEL: "given as LIBREDI_LOG_LEVEL: a shell, or an old .env, may hold a LOG_LEVEL",
  CONNECTORS_CONFIG: "a path in the container, set by compose.yaml",
  LIBREDI_DATABASE_URL: "made by compose.yaml from the password of each service",
  LIBREDI_MASTER_KEYS: "of an earlier version: a connection test names it only to refuse it",
  LIBREDI_API_URL: "the address of the api on the network of the stack, set by compose.yaml",
  TRANSLATOR_URL:
    "of the api, which is not on the network of the translator yet (docs/development.md)",
  LIBREDI_TRUSTED_FORWARDERS: "the proxies of the stack, set by compose.yaml",
};

describe("the settings of .env", () => {
  it.each([
    "docs/operations.md",
    "docs/mcp-remote.md",
    "docs/sftp-gateway.md",
    "docs/install.md",
    "docs/translator.md",
  ])("that %s names reach the services that read them", (page) => {
    const documented = names(
      read(page),
      /\b((?:LIBREDI|MCP|CONNECTORS|TRANSLATOR)_[A-Z0-9_]+|LOG_LEVEL)\b/g,
    );
    const forgotten = [...documented].filter(
      (name) => readByServices.has(name) && !passed.has(name) && !(name in ELSEWHERE),
    );
    expect(forgotten).toEqual([]);
  });

  it("are all used by Compose, those of .env.example", () => {
    const given = names(read(".env.example"), /^([A-Z][A-Z0-9_]*)=/gm);
    expect(given.size).toBeGreaterThan(20);
    expect([...given].filter((name) => !passed.has(name))).toEqual([]);
  });

  it("take the default of the service when they are empty", () => {
    // `NAME=` in .env is an empty value, which a service may refuse or read as 0.
    const compose = read("compose.yaml");
    for (const name of [
      "LIBREDI_WORKER_CONCURRENCY",
      "LIBREDI_WORKER_NOTIFY",
      "LIBREDI_LOG_LEVEL",
    ]) {
      expect(compose).toMatch(new RegExp(`\\$\\{${name}:-[a-z0-9]+\\}`));
      expect(compose).not.toMatch(new RegExp(`\\$\\{${name}(:-)?\\}`));
    }
  });

  it.each(Object.keys(ELSEWHERE))("%s is still read by a service, and not passed", (name) => {
    expect(readByServices.has(name)).toBe(true);
    expect(passed.has(name)).toBe(false);
  });
});
