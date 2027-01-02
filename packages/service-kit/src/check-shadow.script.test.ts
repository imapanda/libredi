import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/check-shadow.sh with a stand-in for docker: it says OK only when every fact that makes
 * shadow mode certain is there, and a fact it cannot read is a problem, never an OK.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-check-shadow-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
const install = join(folder, "libredi");
mkdirSync(bin);
writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
case "$*" in
  "compose config --format json") [ -z "\${STUB_CONFIG_FAILS:-}" ] || exit 1; printf '%s' "$STUB_CONFIG" ;;
  "compose ps --quiet api") echo api1 ;;
  *".Config.Env"*" api1") printf 'PATH=/bin\\n%s\\n' "\${STUB_API_ENV-LIBREDI_SHADOW_MODE=on}" ;;
  "ps --quiet --filter label=com.docker.compose.service=as2-gateway") printf '%s' "\${STUB_AS2:-}" ;;
  "ps --quiet --filter label=com.docker.compose.service=as2-receiver") printf '%s' "\${STUB_AS2_RECEIVER:-}" ;;
  "compose ps --quiet connectors") printf '%s\\n' \${STUB_IDS-c1} ;;
  *".Config.Env"*) printf 'PATH=/bin\\n%s\\n' "\${STUB_ENV-LIBREDI_SHADOW_DIR=/var/lib/libredi/shadow}" ;;
  *".State.Status"*) echo "\${STUB_STATE-running}" ;;
  *".NetworkSettings.Networks"*) printf '%s\\n' \${STUB_NETWORKS-libredi_db libredi_egress} ;;
  "network inspect"*libredi_db) echo true ;;
  "network inspect"*libredi_egress) echo "\${STUB_INTERNAL-true}" ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
);
chmodSync(join(bin, "docker"), 0o755);

/** What \`docker compose config\` says of the stack, as Compose writes it. */
const config = (change: {
  dir?: string | undefined;
  internal?: boolean;
  networks?: object;
  hostIp?: string;
  said?: string;
  as2?: boolean;
}) =>
  JSON.stringify({
    networks: {
      db: { name: "libredi_db", internal: true },
      edge: { name: "libredi_edge" },
      egress: {
        name: "libredi_egress",
        ...((change.internal ?? true) ? { internal: true } : {}),
      },
    },
    services: {
      api: { environment: { LIBREDI_SHADOW_MODE: change.said ?? "on" } },
      connectors: {
        environment: {
          LIBREDI_SEAL_PRIVATE_KEYS: "the-private-keys",
          ...("dir" in change
            ? { LIBREDI_SHADOW_DIR: change.dir }
            : { LIBREDI_SHADOW_DIR: "/var/lib/libredi/shadow" }),
        },
        networks: { db: null, egress: null, ...change.networks },
      },
      proxy: { ports: [{ host_ip: change.hostIp ?? "127.0.0.1", target: 80, published: "8080" }] },
      ...(change.as2 ? { "as2-gateway": { profiles: ["as2"] } } : {}),
    },
  });

function check(env: Record<string, string> = {}, args: string[] = []) {
  const result = spawnSync("sh", [join(install, "scripts/check-shadow.sh"), ...args], {
    encoding: "utf8",
    cwd: folder,
    env: {
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      HOME: folder,
      STUB_CONFIG: config({}),
      ...env,
    },
  });
  const problems = result.stdout.split("\n").filter((line) => line.startsWith("PROBLEM"));
  return { status: result.status, out: result.stdout, err: result.stderr, problems };
}
const connectors = (content: string) =>
  writeFileSync(join(install, "config/connectors/connectors.json"), content);

describe("scripts/check-shadow.sh", () => {
  beforeEach(() => {
    rmSync(install, { recursive: true, force: true });
    mkdirSync(join(install, "scripts"), { recursive: true });
    mkdirSync(join(install, "config/connectors"), { recursive: true });
    copyFileSync(join(root, "scripts/check-shadow.sh"), join(install, "scripts/check-shadow.sh"));
    writeFileSync(join(install, ".env"), "POSTGRES_PASSWORD=x\n");
    connectors('{"shadow":true,"endpoints":[]}');
  });

  it("says OK when the mode holds in what would start and in what runs", () => {
    const run = check();
    expect([run.status, run.err, run.problems]).toEqual([0, "", []]);
    expect(run.out).toContain("the connectors run in shadow mode, and their networks lead nowhere");
    expect(run.out).toContain("OK: in shadow mode, nothing reaches anyone");
    expect(run.out).not.toContain("the-private-keys");
    // Before the first start, nothing runs yet.
    const before = check({ STUB_IDS: "" }, ["--before-start"]);
    expect([before.status, before.problems]).toEqual([0, []]);
  });

  it.each([
    [
      "compose.shadow.yaml lost",
      { STUB_CONFIG: config({ dir: undefined }) },
      "would start without",
    ],
    ["an override that empties it", { STUB_CONFIG: config({ dir: "" }) }, "would start without"],
    [
      "an override that opens the network",
      { STUB_CONFIG: config({ internal: false }) },
      "would have a network that leads out of the machine: egress",
    ],
    [
      "an override that adds one",
      { STUB_CONFIG: config({ networks: { edge: null } }) },
      "would have a network that leads out of the machine: edge",
    ],
    [
      "a port published",
      { STUB_CONFIG: config({ hostIp: "0.0.0.0" }) },
      "published beyond this machine: proxy",
    ],
    [
      "a console that would show deliveries as real ones",
      { STUB_CONFIG: config({ said: "" }) },
      "the console would not say that nothing is sent",
    ],
    [
      "the AS2 gateway among what starts",
      { STUB_CONFIG: config({ as2: true }) },
      "take as2 out of COMPOSE_PROFILES",
    ],
    [
      "an AS2 gateway that still runs",
      { STUB_AS2: "g1" },
      "an AS2 gateway runs on this machine (g1",
    ],
    [
      "a replica of it that only receives, alone",
      { STUB_AS2_RECEIVER: "r1" },
      "an AS2 gateway runs on this machine (r1",
    ],
    ["a stack that cannot be read", { STUB_CONFIG_FAILS: "1" }, "cannot read the stack"],
    ["an api that started without it", { STUB_API_ENV: "" }, "the console does not say"],
    ["connectors that run without it", { STUB_ENV: "" }, "stop them now"],
    ["connectors that stopped", { STUB_IDS: "" }, "the connectors do not run"],
    ["connectors that restart", { STUB_STATE: "restarting" }, "are restarting"],
    [
      "a network made before",
      { STUB_INTERNAL: "false" },
      "leads out of the machine: libredi_egress",
    ],
    ["networks that cannot be read", { STUB_NETWORKS: "" }, "leads out of the machine: (unknown)"],
  ] as [string, Record<string, string>, string][])("finds %s", (_what, env, message) => {
    const run = check(env);
    expect(run.status).toBe(1);
    expect(run.problems).toEqual([expect.stringContaining(message)]);
    expect(run.out).not.toContain("OK:");
  });

  it.each([
    ["does not say it", '{"endpoints":[]}'],
    ["says it is off", '{"shadow":false}'],
    ["is not JSON", "{"],
  ])("finds a connectors.json that %s", (_what, content) => {
    connectors(content);
    const run = check();
    expect(run.status).toBe(1);
    expect(run.problems).toEqual([expect.stringContaining('does not say "shadow": true')]);
  });

  it("refuses an option it does not know", () => {
    expect(check({}, ["--now"]).status).toBe(2);
  });
});
