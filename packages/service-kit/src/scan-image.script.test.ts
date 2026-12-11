import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/*
 * scripts/scan-image.sh with a stand-in for docker and for Grype: what it asks of them, and what it
 * does with the findings Grype gives back. The real thing is run by the CI, on the images.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const script = join(root, "scripts/scan-image.sh");
const folder = mkdtempSync(join(tmpdir(), "libredi-scan-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const hasJq = spawnSync("jq", ["--version"]).status === 0;

function executable(name: string, body: string): string {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// Records what it is asked; `image inspect` says the image is there unless STUB_NO_IMAGE is set.
executable(
  "docker",
  `echo "$*" >>"$DOCKER_LOG"
if [ "$1 $2" = "image inspect" ] && [ -n "\${STUB_NO_IMAGE:-}" ]; then exit 1; fi
exit 0`,
);
// Writes the findings of the test where `--file` says, as Grype does.
const grype = executable(
  "grype",
  `while [ "$#" -gt 0 ]; do
  if [ "$1" = "--file" ]; then cp "$STUB_FINDINGS" "$2"; fi
  shift
done`,
);

interface Match {
  id: string;
  severity: string;
  state?: string;
  fixedIn?: string[];
  name?: string;
  version?: string;
}

function findings(matches: Match[], ignored = 0): string {
  const path = join(folder, `findings-${Math.random().toString(36).slice(2)}.json`);
  const match = (m: Match) => ({
    vulnerability: {
      id: m.id,
      severity: m.severity,
      dataSource: `https://example.test/${m.id}`,
      fix: { state: m.state ?? "fixed", versions: m.fixedIn ?? ["2.0"] },
    },
    artifact: { name: m.name ?? "libexample", version: m.version ?? "1.0", type: "apk" },
  });
  writeFileSync(
    path,
    JSON.stringify({
      descriptor: { db: { status: { built: "2026-11-30T05:00:00Z" } } },
      matches: matches.map(match),
      ignoredMatches: Array.from({ length: ignored }, () =>
        match({ id: "CVE-ignored", severity: "High" }),
      ),
    }),
  );
  return path;
}

function scan(args: string[], env: Record<string, string> = {}) {
  const log = join(folder, `docker-${Math.random().toString(36).slice(2)}.log`);
  const summary = join(folder, `summary-${Math.random().toString(36).slice(2)}.md`);
  writeFileSync(log, "");
  const result = spawnSync("sh", [script, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${folder}:${process.env["PATH"] ?? ""}`,
      HOME: folder,
      RUNNER_TEMP: folder,
      GRYPE_BIN: grype,
      DOCKER_LOG: log,
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  return {
    status: result.status,
    out: result.stdout,
    err: result.stderr,
    docker: readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
  };
}

describe.skipIf(!hasJq)("scripts/scan-image.sh", () => {
  it("passes an image that has nothing to fix, and says so in the summary of the job", () => {
    const result = scan(["api"], { STUB_FINDINGS: findings([]) });
    expect(result.status).toBe(0);
    expect(result.summary).toContain("### Image libredi/api");
    expect(result.summary).toContain("database of 2026-11-30");
    expect(result.summary).toContain("| Critical | 0 | 0 |");
    expect(result.summary).toContain("**No high or critical vulnerability with a fix.**");
    // What the job prints is what the summary says.
    expect(result.out).toBe(result.summary);
  });

  it("fails on a high or a critical vulnerability that has a fix, and lists it", () => {
    const result = scan(["worker"], {
      STUB_FINDINGS: findings([
        {
          id: "CVE-1",
          severity: "High",
          name: "libssl3",
          version: "3.5.9-r0",
          fixedIn: ["3.5.9-r1"],
        },
        {
          id: "CVE-2",
          severity: "Critical",
          name: "zlib",
          version: "1.3",
          fixedIn: ["1.4", "1.5"],
        },
        { id: "CVE-3", severity: "Medium" },
      ]),
    });
    expect(result.status).toBe(1);
    expect(result.err).toContain(
      "worker has 2 high or critical vulnerabilities that a newer package fixes",
    );
    expect(result.err).toContain(".grype.yaml");
    expect(result.summary).toContain("**2 high or critical vulnerabilities have a fix:**");
    expect(result.summary).toContain(
      "| libssl3 | 3.5.9-r0 | [CVE-1](https://example.test/CVE-1) | High | 3.5.9-r1 |",
    );
    expect(result.summary).toContain(
      "| zlib | 1.3 | [CVE-2](https://example.test/CVE-2) | Critical | 1.4, 1.5 |",
    );
    // The medium one is counted, not listed.
    expect(result.summary).toContain("| Medium | 1 | 1 |");
    expect(result.summary).not.toContain("[CVE-3]");
  });

  it("does not fail on what nobody can fix yet, nor on what is not high or critical", () => {
    const result = scan(["translator"], {
      STUB_FINDINGS: findings([
        { id: "CVE-10", severity: "Critical", state: "not-fixed", fixedIn: [] },
        { id: "CVE-11", severity: "High", state: "wont-fix", fixedIn: [] },
        { id: "CVE-12", severity: "High", state: "unknown", fixedIn: [] },
        { id: "CVE-13", severity: "Low" },
        { id: "CVE-14", severity: "Negligible" },
      ]),
    });
    expect(result.status).toBe(0);
    expect(result.summary).toContain("| Critical | 1 | 0 |");
    expect(result.summary).toContain("| High | 2 | 0 |");
    expect(result.summary).toContain("| Low | 1 | 1 |");
    expect(result.summary).toContain("**No high or critical vulnerability with a fix.**");
  });

  it("says how many findings .grype.yaml ignored", () => {
    const result = scan(["mcp"], { STUB_FINDINGS: findings([], 3) });
    expect(result.status).toBe(0);
    expect(result.summary).toContain("3 finding(s) are ignored by .grype.yaml.");
    expect(scan(["mcp"], { STUB_FINDINGS: findings([]) }).summary).not.toContain("ignored by");
  });

  it("scans the image that the smoke test built, and builds it only when it is missing", () => {
    const there = scan(["api"], { STUB_FINDINGS: findings([]) });
    expect(there.docker).toEqual(["image inspect libredi/api:smoke"]);

    const missing = scan(["api"], { STUB_FINDINGS: findings([]), STUB_NO_IMAGE: "1" });
    expect(missing.docker).toEqual([
      "image inspect libredi/api:smoke",
      `build --tag libredi/api:smoke --file ${root}/services/api/Dockerfile ${root}`,
    ]);
    const connectors = scan(["connectors"], { STUB_FINDINGS: findings([]), STUB_NO_IMAGE: "1" });
    expect(connectors.docker[1]).toBe(
      `build --tag libredi/connectors:smoke ${root}/services/connectors`,
    );
    const postgres = scan(["postgres"], { STUB_FINDINGS: findings([]), STUB_NO_IMAGE: "1" });
    expect(postgres.docker).toEqual([
      "image inspect libredi/postgres:scan",
      `build --tag libredi/postgres:scan ${root}/infra/postgres`,
    ]);
    const proxy = scan(["proxy"], { STUB_FINDINGS: findings([]), STUB_NO_IMAGE: "1" });
    expect(proxy.docker).toEqual([
      "image inspect libredi/proxy:scan",
      `build --tag libredi/proxy:scan ${root}/infra/caddy`,
    ]);
    expect(proxy.summary).toContain("### Image libredi/proxy");
  });

  it("pulls and scans a published image instead, when it is given one", () => {
    const published = scan(["api", "ghcr.io/imapanda/libredi-api:edge"], {
      STUB_FINDINGS: findings([]),
    });
    expect(published.status).toBe(0);
    expect(published.docker).toEqual(["pull --quiet ghcr.io/imapanda/libredi-api:edge"]);
    expect(published.summary).toContain("### Image ghcr.io/imapanda/libredi-api:edge");
    const pinned = `ghcr.io/imapanda/libredi-api@sha256:${"a".repeat(64)}`;
    expect(scan(["api", pinned], { STUB_FINDINGS: findings([]) }).docker).toEqual([
      `pull --quiet ${pinned}`,
    ]);
    // What is not an image reference reaches neither docker nor Grype.
    for (const bad of ["ghcr.io/x:edge;id", "--help", "ghcr.io/x:$(id)", "a b"]) {
      const refused = scan(["api", bad], { STUB_FINDINGS: findings([]) });
      expect([refused.status, refused.docker]).toEqual([2, []]);
      expect(refused.err).toContain("is not an image reference");
    }
  });

  it("refuses a service it does not know, and a missing one, before it does anything", () => {
    const unknown = scan(["frontend"], { STUB_FINDINGS: findings([]) });
    expect([unknown.status, unknown.err]).toEqual([2, "unknown service: frontend\n"]);
    expect(unknown.docker).toEqual([]);
    const none = scan([], { STUB_FINDINGS: findings([]) });
    expect(none.status).toBe(2);
    expect(none.err).toContain("usage: scripts/scan-image.sh");
  });

  it("refuses a Grype whose checksum is not the pinned one", () => {
    const supported = ["Linux-x86_64", "Linux-aarch64", "Darwin-arm64", "Darwin-x86_64"].includes(
      `${spawnSync("uname", ["-s"], { encoding: "utf8" }).stdout.trim()}-${spawnSync("uname", ["-m"], { encoding: "utf8" }).stdout.trim()}`,
    );
    if (!supported) {
      return;
    }
    // A download that is not the release: whatever curl brings, the checksum decides.
    executable(
      "curl",
      `while [ "$#" -gt 0 ]; do
  if [ "$1" = "--output" ]; then echo "not the release" >"$2"; fi
  shift
done`,
    );
    const work = mkdtempSync(join(folder, "work-"));
    const result = scan(["api"], { STUB_FINDINGS: findings([]), GRYPE_BIN: "", RUNNER_TEMP: work });
    expect(result.status).toBe(1);
    expect(result.err).toMatch(
      /grype_0\.\d+\.\d+_\w+\.tar\.gz has the checksum [0-9a-f]{64}, expected [0-9a-f]{64}/,
    );
    // Nothing that failed the check is kept to be used the next time.
    expect(
      spawnSync("sh", ["-c", `ls "${work}"/*/ | grep -c tar.gz`], {
        encoding: "utf8",
      }).stdout.trim(),
    ).toBe("0");
  });
});
