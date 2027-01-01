// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a setting of Compose
import { describe, expect, it } from "vitest";
import { type Tree, workingTree } from "./baseline.ts";
import { compareSurfaces, metrics, scripts, settings } from "./surfaces.ts";

const now = workingTree();

/** This checkout with some files changed: what is given is replaced in every file of the folder. */
function changed(folder: RegExp, from: string | RegExp, to: string): Tree {
  let used = false;
  const tree = {
    ...now,
    text: (path: string) => {
      const text = now.text(path);
      if (!folder.test(path)) return text;
      const other = text.replaceAll(from, to);
      used ||= other !== text;
      return other;
    },
  };
  // A planted change that changes nothing would prove nothing.
  compareSurfaces(now, tree);
  expect(used, `${from} in ${folder}`).toBe(true);
  return tree;
}

describe("the surfaces of this checkout", () => {
  it("are found", () => {
    expect(metrics(now).get("libredi_http_requests_total")).toEqual({
      type: "counter",
      labels: ["method", "route", "status"],
    });
    // Registered by the connectors, in Go, and by the TypeScript services.
    expect(metrics(now).get("libredi_jobs_total")).toEqual({
      type: "counter",
      labels: ["outcome", "queue", "type"],
    });
    expect(settings(now).get("LIBREDI_PORT")).toMatchObject({ default: "8080" });
    expect(settings(now).get("POSTGRES_PASSWORD")).toMatchObject({ required: true });
    expect([...(scripts(now).get("scripts/backup.sh") ?? [])]).toContain("--recipients");
    expect(scripts(now).has("scripts/test-database.sh")).toBe(false);
  });

  it("are no break of themselves", () => {
    expect(compareSurfaces(now, now)).toEqual([]);
  });
});

describe("a change of what people rely on", () => {
  it.each<[string, Tree, string[]]>([
    [
      "a renamed metric",
      changed(/^(packages|infra)\//, "libredi_http_requests_total", "libredi_requests_total"),
      ["metric libredi_http_requests_total: is removed"],
    ],
    [
      "a metric of another type",
      changed(
        /^services\/api\//,
        /registry\.gauge\(\s*"libredi_messages_in_state"/g,
        'registry.counter("libredi_messages_in_state"',
      ),
      ["metric libredi_messages_in_state: gauge becomes counter"],
    ],
    [
      "a label that is gone",
      changed(/^services\/api\/src\/metrics\.ts$/, '["environment", "state"]', '["state"]'),
      ["metric libredi_messages_in_state: label environment is removed"],
    ],
    [
      "a metric of a script",
      changed(
        /^(scripts|infra)\//,
        "libredi_backup_last_success_timestamp_seconds",
        "libredi_backup_time",
      ),
      ["metric libredi_backup_last_success_timestamp_seconds: is removed"],
    ],
    [
      "a renamed alert",
      changed(
        /^infra\/observability\/prometheus\/alerts\.yml$/,
        "LibrediServiceDown",
        "LibrediDown",
      ),
      ["alert LibrediServiceDown: is removed"],
    ],
    [
      "a setting that is gone",
      changed(/^(compose.*\.yaml|\.env\.example)$/, "LIBREDI_HSTS_MAX_AGE", "LIBREDI_HSTS"),
      ["setting LIBREDI_HSTS_MAX_AGE: is removed"],
    ],
    [
      "another default",
      changed(/^compose\.yaml$/, "{LIBREDI_PORT:-8080}", "{LIBREDI_PORT:-80}"),
      ["setting LIBREDI_PORT: default 8080 becomes 80"],
    ],
    [
      "a new setting that nobody writes",
      changed(/^compose\.yaml$/, /\$\{LIBREDI_HSTS_MAX_AGE:-/g, "$${LIBREDI_REGION:?Set it}$&"),
      ["setting LIBREDI_REGION: is now required, and scripts/init-env.sh does not add it"],
    ],
    [
      "a renamed volume, whose data would stay behind",
      changed(/^compose\.yaml$/, "postgres-data", "database"),
      ["Compose volume postgres-data: is removed"],
    ],
    [
      "a renamed service",
      changed(/^compose\.yaml$/, /^ {2}worker:$/gm, "  processor:"),
      ["Compose service worker: is removed"],
    ],
    [
      "a profile that is gone",
      changed(/^compose\.yaml$/, "profiles: [tls]", "profiles: [https]"),
      ["Compose profile tls: is removed"],
    ],
    [
      "a service that a profile now starts",
      changed(/^compose\.yaml$/, /^ {2}mcp:$/gm, "  mcp:\n    profiles: [tls]"),
      ["Compose service mcp: now starts only with a profile"],
    ],
    [
      "an option of a script that is gone",
      changed(/^scripts\/backup\.sh$/, "--sign-key)", "--signing-key)"),
      ["scripts/backup.sh: option --sign-key: is removed"],
    ],
    [
      "a renamed error code",
      changed(/^(packages|services|docs)\//, "UNT_COUNT_MISMATCH", "WRONG_UNT_COUNT"),
      [
        "error code of docs/validation-errors.md UNT_COUNT_MISMATCH: is removed",
        "code UNT_COUNT_MISMATCH: is removed",
      ],
    ],
  ])("%s", (_, tree, expected) => {
    expect(compareSurfaces(now, tree)).toEqual(expected);
  });

  it("is never compared with nothing: a surface that is not found stops the comparison", () => {
    const empty = (path: RegExp) => ({
      ...now,
      text: (one: string) => (path.test(one) ? "" : now.text(one)),
    });
    for (const [path, message] of [
      [/\.(ts|go)$/, /no metric is found/],
      [/alerts\.yml$/, /no alert is found/],
      [/^scripts\//, /no option of a script is found/],
      [/validation-errors\.md$/, /no error code of .* is found/],
    ] as const) {
      expect(() => compareSurfaces(empty(path), now), String(path)).toThrow(message);
    }
  });

  it("lets through a setting that only a new Compose file needs", () => {
    const path = "compose.region.yaml";
    const tree = {
      ...now,
      paths: [...now.paths, path],
      has: (one: string) => one === path || now.has(one),
      text: (one: string) =>
        one === path ? "services: { api: { environment: { R: '${LIBREDI_REGION:?}' } } }" : now.text(one),
    };
    expect(settings(tree).get("LIBREDI_REGION")).toMatchObject({ required: true });
    expect(compareSurfaces(now, tree)).toEqual([]);
  });

  it("a script that is gone", () => {
    const has = (path: string) => path !== "scripts/backup.sh" && now.has(path);
    const tree = { ...now, has, paths: now.paths.filter(has) };
    expect(compareSurfaces(now, tree)).toEqual(["scripts/backup.sh: is removed"]);
  });
});
