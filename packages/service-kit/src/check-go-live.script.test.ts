import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/check-go-live.sh in a folder laid out as an installation, with stand-ins for docker,
 * curl, getent and crontab, and for check-stack.sh: what it says, and its exit status, when all is
 * ready and for each kind of problem. The stand-ins answer from STUB_* variables; the real stack
 * is checked by hand (docs/go-live-checklist.md).
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-check-go-live-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
const install = join(folder, "libredi");
const backups = join(folder, "backups");
const now = Math.floor(Date.now() / 1000);

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}`);
  chmodSync(join(bin, name), 0o755);
}
// psql answers rows separated by NUL (--record-separator-zero); each query, on standard input, is
// told by a word it holds.
stub(
  "docker",
  `rows() { printf '%s' "$1" | tr '\\n' '\\000'; }
case "$*" in
  "compose config --services") printf '%s\\n' $STUB_SERVICES ;;
  "compose ps --all --format {{.Service}}") printf '%s\\n' $STUB_SERVICES $STUB_STRAY ;;
  "compose config --format json")
    [ -z "\${STUB_CONFIG_FAILS:-}" ] || exit 1
    printf '{"services":{"connectors":{"environment":{"LIBREDI_SEAL_PRIVATE_KEYS":"the-private-keys"%s}}}}' "\${STUB_SHADOW:-}" ;;
  "compose ps --format json") [ -z "\${STUB_PS_FAILS:-}" ] || exit 1; printf '%s\\n' "$STUB_PS_JSON" ;;
  *pg_isready*) [ -z "\${STUB_DB_DOWN:-}" ] ;;
  # Compose knows a service of a profile only when the profile is named.
  "compose port sftp-gateway 8080") case "$STUB_SERVICES,\${COMPOSE_PROFILES:-}" in *sftp-gateway*,* | *,sftp | *,*,sftp) ;; *) exit 1 ;; esac; [ -z "\${STUB_ADMIN_PORT:-}" ] || echo "$STUB_ADMIN_PORT" ;;
  "compose exec -T sftp-gateway sh -c "*" sh SFTPGO_HTTPD__BINDINGS__0__ENABLE_WEB_ADMIN false")
    [ -z "\${STUB_WEB_ADMIN:-}" ] ;;
  *"--dbname=sftpgo"*)
    query=$(cat)
    [ -z "\${STUB_SFTP_FAILS:-}" ] || exit 1
    case "$query" in
      *libredi-clean-processed*) rows "\${STUB_SFTP_CLEANING:-1}" ;;
      *events_rules*) rows "\${STUB_SFTP_RULES:-2}" ;;
      *"FROM admins"*) rows "\${STUB_SFTP_ADMINS-admin\n}" ;;
      *) rows "\${STUB_SFTP_USERS:-}" ;;
    esac ;;
  *"exec -T api node"*) [ -z "\${STUB_UNSWEPT:-}" ] || echo "$STUB_UNSWEPT" ;;
  *psql*)
    query=$(cat)
    case "$query" in
      *"stand-in for senders.sql"*) rows "\${STUB_SENDERS:-}" ;;
      *worker.alert_sends*) rows "\${STUB_ALERTS:-2|2030-10-14|0}" ;;
      *api.alert_settings*) [ -z "\${STUB_SAVED_FAILS:-}" ] || exit 1; rows "\${STUB_SAVED_ALERTS:-}" ;;
      *api.reference_counters*) [ -z "\${STUB_NUMBERS_FAIL:-}" ] || exit 1; rows "\${STUB_NUMBERS:-}" ;;
      *api.partners*) [ -z "\${STUB_PARTNERS_FAIL:-}" ] || exit 1; rows "$STUB_PARTNERS" ;;
      *api.endpoints*) rows "$STUB_API_ENDPOINTS" ;;
      *"direction = 'outbound'"*) rows "\${STUB_OUTBOUND:-0}" ;;
      *api.flows*) rows "\${STUB_FLOWS:-3|3}" ;;
      *api.tokens*) rows "\${STUB_TOKENS:-}" ;;
      *) echo "unexpected query: $query" >&2; exit 9 ;;
    esac ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
`,
);
stub(
  "curl",
  `headers=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dump-header) headers=$2; shift 2 ;;
    --output | --max-time | --write-out | --noproxy) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
case "$url" in
  https://*)
    if [ -n "\${STUB_HTTPS_ERROR:-}" ]; then printf '%b\\n' "$STUB_HTTPS_ERROR" >&2; printf 000; exit 60; fi
    printf 'HTTP/2 200\\r\\n%s\\r\\n' "\${STUB_HSTS-strict-transport-security: max-age=31536000}" >"$headers"
    printf 200 ;;
  http://*)
    printf 'HTTP/1.1 %s\\r\\n%s\\r\\n' "\${STUB_HTTP_CODE:-308}" "\${STUB_LOCATION-location: https://edi.pilot.invalid/}" >"$headers"
    printf '%s' "\${STUB_HTTP_CODE:-308}" ;;
esac
`,
);
stub("getent", `[ -z "\${STUB_NO_DNS:-}" ] && echo "203.0.113.10 $2"`);
stub(
  "crontab",
  `printf '%s\\n' "\${STUB_CRONTAB-15 2 * * * cd /srv/libredi && scripts/backup.sh}"`,
);

const published = (service: string, url: string, port: number, target: number) =>
  JSON.stringify({
    Service: service,
    Publishers: [{ URL: url, TargetPort: target, PublishedPort: port, Protocol: "tcp" }],
  });
const READY: Record<string, string> = {
  STUB_SERVICES: "postgres migrate api worker connectors proxy-tls sftp-gateway",
  STUB_PS_JSON: [
    published("proxy", "127.0.0.1", 8080, 80),
    published("proxy-tls", "0.0.0.0", 443, 443),
    published("sftp-gateway", "0.0.0.0", 2022, 2022),
    JSON.stringify({ Service: "api", Publishers: [] }),
  ].join("\n"),
  // user | password | keys | max_sessions | allowed addresses | an API key may act as it |
  // password denied (an API key too) | what the sweeper lacks on /in | overwrites in /in |
  // makes folders in /in | home folder | what else it may do that a partner does not need |
  // a quota | a limit to the size of a file
  STUB_SFTP_USERS: gatewayUsers("retail|0|1|2|1|0|1||0|0|", "wholesale|0|2|4|0|0|1||0|0|"),
  STUB_UNSWEPT: "0",
  // id | environment | a flow for what it sends is enabled | name
  STUB_PARTNERS:
    "3|test|1|Sample Retail\n7|production|1|Sample Retail\n8|production|0|Sample Wholesale\n",
  // environment | partner | name
  STUB_API_ENDPOINTS: "production|7|sftp-retail\nproduction||erp-out\ntest|3|sftp-gateway\n",
};
/** The users of the gateway: the sweeper's account, and the partners given, without their folders. */
function gatewayUsers(...partners: string[]) {
  return ["libredi-sweeper|0|0|0|0|1|0||0|0|/srv/sftpgo||0|0", ...partners.map(homed)]
    .map((row) => `${row}\n`)
    .join("");
}
/** A user with its home folder in its place, a quota and a limit to its files unless it says. */
function homed(row: string) {
  const cells = row.split("|");
  const [risky = "", quota = "1", size = "1"] = cells.slice(10);
  return [...cells.slice(0, 10), `/srv/sftpgo/${cells[0]}`, risky, quota, size].join("|");
}
// An age private key of the right shape, made here so that no file of the repository holds one.
const AGE_KEY = `AGE-SECRET-${"KEY-1"}${"Q".repeat(58)}`;

/** The connectors of an installation ready to go live: production intake, the gateway swept. */
const CONNECTORS = {
  intake: { url: "http://api:8080", environment: "production" },
  sftpGateway: {
    partners: { retail: "7", wholesale: "8" },
    sweep: {
      url: "http://sftp-gateway:8080",
      apiKey: { file: "/etc/libredi/secrets/sftpgo-api-key" },
      account: "libredi-sweeper",
    },
  },
  endpoints: [],
};

/** A fresh installation folder, ready to go live, which a test then changes. */
function layout() {
  rmSync(install, { recursive: true, force: true });
  rmSync(backups, { recursive: true, force: true });
  for (const dir of [
    "scripts/upgrade-checks",
    "config/alerts",
    "config/connectors",
    "data/metrics",
  ]) {
    mkdirSync(join(install, dir), { recursive: true });
  }
  copyFileSync(join(root, "scripts/check-go-live.sh"), join(install, "scripts/check-go-live.sh"));
  writeFileSync(
    join(install, "scripts/upgrade-checks/senders.sql"),
    "-- stand-in for senders.sql\n",
  );
  writeFileSync(
    join(install, "scripts/check-stack.sh"),
    `#!/bin/sh\necho "Services"\necho "  ok       api: 1 running, healthy"\n[ -z "\${STUB_STACK_TEST:-}" ] || { echo "  PROBLEM  test: 2 failed messages wait for a person"; [ -n "\${STUB_STACK_DOWN:-}" ] || { echo "1 problems need a person"; exit 1; }; }\n[ -z "\${STUB_STACK_DOWN:-}" ] || { echo "  PROBLEM  api: not started"; exit 1; }\n`,
  );
  chmodSync(join(install, "scripts/check-stack.sh"), 0o755);
  writeFileSync(
    join(install, ".env"),
    "LIBREDI_DOMAIN=edi.pilot.invalid\nLIBREDI_SEAL_PUBLIC_KEY=cHVibGlj\nLIBREDI_SEAL_PRIVATE_KEYS=2030-10:c2VjcmV0LW9mLXRoZS10ZXN0\nLIBREDI_RETENTION_APPLY=off\n",
  );
  chmodSync(join(install, ".env"), 0o600);
  writeFileSync(
    join(install, ".libredi-install"),
    "version=v1.0.0-rc.1\nfrom=release\nstate=complete\n",
  );
  writeFileSync(
    join(install, "config/alerts/alerts.json"),
    JSON.stringify({
      environments: {
        production: { channels: [{ type: "email", to: ["ops@pilot.invalid"], endpoint: "mail" }] },
      },
    }),
  );
  writeFileSync(join(install, "config/connectors/connectors.json"), JSON.stringify(CONNECTORS));
  mkdirSync(join(install, "config/secrets"), { recursive: true });
  writeFileSync(join(install, "config/secrets/sftpgo-api-key"), "key-of-the-test\n", {
    mode: 0o600,
  });
  writeFileSync(
    join(install, "data/metrics/libredi_backup_verify.prom"),
    `libredi_backup_last_verified_timestamp_seconds ${now - 86400}\n`,
  );
  backup(
    "libredi-2030-10-14",
    "2030-10-14T02:15:00Z",
    "encryption: age, to the public keys:\n  age1first\n  age1second",
    true,
  );
}

/** A backup of backup.sh: its backup.txt only. */
function backup(name: string, created: string, encryption: string, signed: boolean) {
  mkdirSync(join(backups, name), { recursive: true });
  writeFileSync(
    join(backups, name, "backup.txt"),
    [
      `created: ${created}`,
      "database: 18",
      encryption,
      signed ? "signed by: SHA256:abc" : "signed by: nobody",
      "",
    ]
      .filter((line) => line !== null)
      .join("\n"),
  );
}

function check(env: Record<string, string> = {}, args = ["--backups", backups], cwd = folder) {
  const result = spawnSync("sh", [join(install, "scripts/check-go-live.sh"), ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: folder, ...READY, ...env },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const lines = (out: string, kind: "PROBLEM" | "note") =>
  out
    .split("\n")
    .filter((line) => line.startsWith(`  ${kind}`))
    .map((line) => line.replace(/^ {2}(PROBLEM|note) +/, ""));
const problems = (out: string) => lines(out, "PROBLEM");

// A test here runs the script up to four times, a second or more each on a GitHub runner: the
// default limit of 5 s is under what the longest ones take.
describe("scripts/check-go-live.sh", { timeout: 30_000 }, () => {
  beforeEach(layout);

  it("finds no problem on an installation ready to go live, and lists what to confirm by hand", () => {
    const run = check();
    expect(run.err).toBe("");
    expect(problems(run.out)).toEqual([]);
    expect(run.out).toContain("    ok       api: 1 running, healthy");
    expect(run.out).toContain("ok       shadow mode is off");
    expect(run.out).toContain("ok       https://edi.pilot.invalid answers, with a certificate");
    expect(run.out).toContain("ok       HSTS is sent");
    expect(run.out).toContain("ok       http://edi.pilot.invalid is sent to HTTPS");
    expect(run.out).toContain(
      "ok       no service but HTTPS and the SFTP gateway is published on every address",
    );
    expect(run.out).toContain(
      "ok       the sealing key pair of the endpoints' secrets is set in .env",
    );
    expect(run.out).toContain("ok       .env is readable by its owner only");
    expect(run.out).toContain(
      "ok       the newest backup, libredi-2030-10-14, is encrypted to 2 public keys and signed",
    );
    expect(run.out).toContain("ok       a backup was restored and checked within 8 days");
    expect(run.out).toContain("ok       the alerts of production go to 1 channels");
    expect(run.out).toContain(
      "ok       2 alerts were handed to the connectors, the last on 2030-10-14",
    );
    expect(run.out).toContain("ok       every partner has its identifiers");
    expect(run.out).toContain("ok       3 flows are enabled in production");
    expect(run.out).toContain(
      "ok       files taken in and recorded in production: retail (SFTP), wholesale (SFTP)",
    );
    expect(run.out).toContain(
      "ok       the interchanges to each partner with a flow in production have numbers",
    );
    expect(run.out).toContain("[ ] the numbers of the interchanges to each partner go on from");
    expect(run.out).toContain(
      "ok       2 active users log in with keys only, each with a session limit, and overwrite nothing in in/",
    );
    expect(run.out).toContain("ok       installed with install.sh: v1.0.0-rc.1, complete");
    expect(lines(run.out, "note")).toEqual([
      "the SFTP gateway is published on port 2022 of every address: open it to the partners only",
      "wholesale may connect from any address: its filters.allowed_ip, when the partner's are known",
      "LIBREDI_RETENTION_APPLY=off in .env (docs/operations.md#what-is-kept-and-for-how-long)",
      "the images are built here, not the signed ones of a release (docs/install.md#signatures)",
    ]);
    expect(run.out).toContain("To confirm by hand");
    expect(run.out).toContain("[ ] a copy of LIBREDI_SEAL_PRIVATE_KEYS (.env), kept apart");
    expect(run.out).toContain("ok       the gateway's rules are those of this version");
    expect(run.out).toContain(
      "ok       the settings let the sweeper send again the files whose hook call failed, for 2 users",
    );
    expect(run.out).toContain("ok       its last sweep looked at every user");
    expect(run.out).toContain("[ ] one alert sent end to end and received, on each channel");
    expect(run.out).toContain("[ ] something outside this machine tells you when it stops");
    expect(run.out).toContain("[ ] an upgrade from the previous release tried on a copy");
    expect(run.out).toMatch(
      /OK: no problem found; confirm the items above by hand before real traffic\n$/,
    );
    expect(run.status).toBe(0);
    // Never a secret.
    expect(run.out).not.toContain("c2VjcmV0");
  });

  it("names what is wrong with the stack, the address and the keys, and exits 1", () => {
    writeFileSync(join(install, ".env"), "LIBREDI_DOMAIN=edi.pilot.invalid\n");
    chmodSync(join(install, ".env"), 0o644);
    writeFileSync(join(install, "libredi-backup.key"), `# created: 2030-10-01\n${AGE_KEY}\n`);
    writeFileSync(join(backups, "libredi.key"), `${AGE_KEY}\n`);
    backup("libredi-2030-10-15", "2030-10-15T02:15:00Z", "encryption: none", false);
    const run = check({
      STUB_STACK_DOWN: "1",
      STUB_HTTPS_ERROR: "curl: (60) SSL certificate problem:\\033[2J self-signed certificate",
      STUB_HTTP_CODE: "200",
      STUB_LOCATION: "",
      STUB_PS_JSON: [
        published("proxy-tls", "0.0.0.0", 443, 443),
        published("api", "0.0.0.0", 8080, 8080),
      ].join("\n"),
    });
    expect(problems(run.out)).toEqual([
      "check-stack.sh found what needs a person (above)",
      "https://edi.pilot.invalid/api/healthz: curl: (60) SSL certificate problem:[2J self-signed certificate",
      "http://edi.pilot.invalid answers 200, not a redirect to HTTPS: port 80 open, for Let's Encrypt too",
      "api is published on port 8080 of every address: Docker passes the host's firewall; bind it to 127.0.0.1 (docs/operations.md#before-exposing-the-stack)",
      "no sealing key pair of the endpoints' secrets in .env: scripts/init-env.sh adds it (docs/operations.md#the-sealing-keys-of-the-secrets)",
      ".env, which holds the passwords and the sealing keys, is readable by others (mode 644): chmod 600 .env",
      `${backups}/libredi.key holds an age private key, which opens every backup: move it off this machine (docs/backup.md#the-keys)`,
      `${install}/libredi-backup.key holds an age private key, which opens every backup: move it off this machine (docs/backup.md#the-keys)`,
      "the newest backup, libredi-2030-10-15, is not encrypted to a public key: give backup.sh --recipients (docs/backup.md#the-keys)",
    ]);
    expect(run.out).toContain("    PROBLEM  api: not started");
    expect(run.out).toMatch(/9 problems to fix before real traffic\n$/);
    expect(run.status).toBe(1);
    expect(run.out).not.toContain(AGE_KEY);
    expect(run.out).not.toContain("\u001b");
  });

  it("refuses a go-live in shadow mode, and one it cannot tell the mode of", () => {
    const on = check({ STUB_SHADOW: ',"LIBREDI_SHADOW_DIR":"/var/lib/libredi/shadow"' });
    expect(on.status).toBe(1);
    expect(problems(on.out)).toEqual([expect.stringContaining("shadow mode is on")]);
    expect(on.out + on.err).not.toContain("the-private-keys");
    const unknown = check({ STUB_CONFIG_FAILS: "1" });
    expect(problems(unknown.out)).toEqual([
      expect.stringContaining("cannot tell whether shadow mode is on"),
    ]);
  });

  it("says when the newest backup is not signed, and when HSTS is not sent", () => {
    backup(
      "libredi-2030-10-15",
      "2030-10-15T02:15:00Z",
      "encryption: age, to the public keys:\n  age1only",
      false,
    );
    const run = check({ STUB_HSTS: "x-content-type-options: nosniff" });
    expect(problems(run.out)).toEqual([
      "https://edi.pilot.invalid sends no HSTS (LIBREDI_HSTS_MAX_AGE, docs/operations.md#before-exposing-the-stack)",
      "the newest backup, libredi-2030-10-15, is not signed: give backup.sh --sign-key (docs/backup.md#the-keys)",
    ]);
    expect(run.status).toBe(1);
  });

  it("says when the newest backup has no encryption line", () => {
    backup("libredi-2030-10-16", "2030-10-16T02:15:00Z", "", true);
    expect(problems(check().out)).toEqual([
      "the newest backup, libredi-2030-10-16, is not encrypted to a public key: give backup.sh --recipients (docs/backup.md#the-keys)",
    ]);
  });

  it("says when there is no backup", () => {
    rmSync(backups, { recursive: true });
    mkdirSync(backups);
    expect(problems(check().out)).toEqual([
      "no backup in " + backups + " (docs/backup.md#back-up)",
    ]);
  });

  it("asks to check a front of your own when .env names no domain, and says what is not scheduled", () => {
    writeFileSync(
      join(install, ".env"),
      "LIBREDI_SEAL_PUBLIC_KEY=cHVi\nLIBREDI_SEAL_PRIVATE_KEYS=2030-10:a2V5\n",
    );
    rmSync(join(install, "data/metrics/libredi_backup_verify.prom"));
    const run = check({ STUB_CRONTAB: "# nothing" }, []);
    expect(problems(run.out)).toEqual([]);
    expect(run.out).toContain("note     no LIBREDI_DOMAIN in .env");
    expect(run.out).toContain("[ ] HTTPS of your own front");
    expect(run.out).toContain("note     give --backups <folder> to check that the newest backup");
    expect(run.out).toContain("note     no backup.sh in the crontab of");
    expect(run.out).toContain(
      "[ ] a backup of this machine restored as a check with scripts/verify-backup.sh",
    );
    expect(run.out).toContain("note     no retention setting in .env");
    expect(run.status).toBe(0);
  });

  it("names what is wrong with the alerts, the partners, the flows, the intake and the tokens", () => {
    writeFileSync(
      join(install, "config/alerts/alerts.json"),
      JSON.stringify({
        environments: {
          production: {
            channels: [{ type: "email", to: ["edi-team@example.org"], endpoint: "m" }],
          },
        },
      }),
    );
    writeFileSync(
      join(install, "config/connectors/connectors.json"),
      JSON.stringify({ ...CONNECTORS, intake: { environment: "test" } }),
    );
    const run = check({
      STUB_ALERTS: "0||2",
      STUB_SENDERS: [
        "production|Sample\u001b[2J Retail|no identifiers|add the identifier its interchanges give as sender (UNB)",
        "test|Sample Wholesale|no identifiers|add the identifier its interchanges give as sender (UNB)",
        "",
      ].join("\n"),
      STUB_FLOWS: "0|1",
      STUB_TOKENS: [
        "soon|connectors intake|2030-10-30",
        "first|first admin (install.sh)|2030-12-30",
        "long|ops admin|never",
        "",
      ].join("\n"),
    });
    expect(problems(run.out)).toEqual([
      "./config/alerts/alerts.json still sends to the example's addresses (example.org)",
      "2 alerts of the last 7 days were not delivered: the endpoints of their channels (docs/operations.md#alerts)",
      "production, Sample[2J Retail: no identifiers: add the identifier its interchanges give as sender (UNB)",
      "no flow is enabled in production: import it into test, then promote it (docs/partner-onboarding.md)",
      // Nobody says production: all of it goes to test, the partners of production included.
      "retail (SFTP) records in test the files of Sample Retail, a partner of production: the api refuses them (environment of the endpoint, or sftpGateway.environments, in ./config/connectors/connectors.json)",
      "wholesale (SFTP) records in test the files of Sample Wholesale, a partner of production: the api refuses them (environment of the endpoint, or sftpGateway.environments, in ./config/connectors/connectors.json)",
      "Sample Retail has a flow enabled in production, and its files go to test: retail (SFTP) (environment of the endpoint, or sftpGateway.environments, in ./config/connectors/connectors.json)",
    ]);
    expect(run.out).toContain("note     test, Sample Wholesale: no identifiers");
    expect(run.out).toContain('note     the token "connectors intake" expires on 2030-10-30');
    expect(run.out).toContain("note     the first admin token of install.sh is still active");
    expect(run.out).toContain('note     the admin token "ops admin" lasts until never');
    expect(run.out).toMatch(/7 problems to fix before real traffic\n$/);
    expect(run.status).toBe(1);
  });

  const sources = (connectors: unknown, env: Record<string, string> = {}) => {
    writeFileSync(join(install, "config/connectors/connectors.json"), JSON.stringify(connectors));
    return check(env).out;
  };

  it("accepts the layout of the install guide: test by default, production named for what is live", () => {
    const guide = {
      intake: { environment: "test" },
      sftpGateway: {
        endpoints: { retail: "sftp-gateway", "retail-live": "sftp-retail" },
        partners: { retail: "3", "retail-live": 7 },
        environments: { "retail-live": "production" },
        sweep: CONNECTORS.sftpGateway.sweep,
      },
      endpoints: [
        { name: "erp-orders", environment: "test", folder: {} },
        { name: "erp-out", environment: "production", folder: {}, poll: { interval: "30s" } },
      ],
    };
    const out = sources(guide, {
      STUB_SFTP_USERS: gatewayUsers("retail|0|1|2|1|0|1||0|0|", "retail-live|0|1|2|1|0|1||0|0|"),
      STUB_OUTBOUND: "1",
    });
    expect(problems(out)).toEqual([]);
    expect(out).toContain(
      "ok       files taken in and recorded in production: erp-out, retail-live (SFTP)",
    );
    expect(out).toContain("note     files taken in and recorded in test: retail (SFTP)");
  });

  it("finds a partner that is live and whose files go to test, whatever the default says", () => {
    const out = sources(
      {
        intake: { environment: "production" },
        sftpGateway: {
          partners: { retail: "3" },
          environments: { retail: "test" },
          sweep: CONNECTORS.sftpGateway.sweep,
        },
      },
      { STUB_SFTP_USERS: gatewayUsers("retail|0|1|2|1|0|1||0|0|") },
    );
    expect(problems(out)).toEqual([
      "Sample Retail has a flow enabled in production, and its files go to test: retail (SFTP) (environment of the endpoint, or sftpGateway.environments, in ./config/connectors/connectors.json)",
    ]);
  });

  it("knows the partner of a polled endpoint by the endpoint of the api, and says who sends nothing", () => {
    const polled = {
      intake: { environment: "production" },
      endpoints: [{ name: "sftp-retail", sftp: {}, poll: {} }],
    };
    expect(sources(polled, { STUB_OUTBOUND: "2" })).toContain(
      "note     flows to partners are enabled in production, and no endpoint or SFTP user takes in the files of the ERP there",
    );
    const silent = sources({
      intake: { environment: "production" },
      endpoints: [{ name: "erp-out", poll: {} }],
    });
    expect(silent).toContain(
      "note     Sample Retail has a flow enabled in production, and no endpoint or SFTP user that records its files there",
    );
    expect(sources({ endpoints: [{ name: "erp-in", folder: {} }] })).toContain(
      "note     no endpoint polls and the gateway has no user: the connectors take nothing in",
    );
  });

  it("checks a gateway started with a profile that .env does not name, and says so", () => {
    const run = check({
      STUB_SERVICES: "postgres migrate api worker connectors",
      STUB_STRAY: "sftp-gateway",
      STUB_ADMIN_PORT: "0.0.0.0:8080",
    });
    expect(problems(run.out)).toEqual([
      expect.stringMatching(
        /^the SFTP gateway was started with a profile that \.env does not name/,
      ),
      expect.stringMatching(/^the gateway's admin API is published on 0\.0\.0\.0:8080/),
    ]);
    expect(run.out).toContain("ok       2 active users log in with keys only");
  });

  it("says so of the HTTPS proxy too", () => {
    const run = check({
      STUB_SERVICES: "postgres migrate api worker connectors sftp-gateway",
      STUB_STRAY: "proxy-tls",
    });
    expect(problems(run.out)).toEqual([
      expect.stringMatching(/^the HTTPS proxy was started with a profile that \.env does not name/),
    ]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "says which files it could not read, and not that none holds an age private key",
    () => {
      const secret = join(install, "of-another-user.key");
      writeFileSync(secret, `${AGE_KEY}\n`);
      chmodSync(secret, 0o000);
      const run = check();
      expect(run.err).toBe("");
      expect(run.out).not.toContain("ok       no age private key");
      expect(run.out).toMatch(
        /note {5}\d+ files or folders could not be read, so whether one holds an age private key is not known: .*of-another-user\.key/,
      );
      rmSync(secret);
      expect(check().out).toContain("ok       no age private key");
    },
  );

  it("finds a user of the gateway that the connectors refuse, as others are named", () => {
    const out = sources({
      intake: { environment: "production" },
      sftpGateway: {
        endpoints: { retail: "sftp-retail" },
        partners: { retail: "7", wholesale: "8" },
        sweep: { ...CONNECTORS.sftpGateway.sweep, users: ["retail"] },
      },
    });
    expect(problems(out)).toEqual([
      "wholesale (SFTP) is not in sftpGateway.endpoints, which names others: the connectors refuse its files (sftpGateway.endpoints of ./config/connectors/connectors.json)",
    ]);
    expect(out).toContain("ok       files taken in and recorded in production: retail (SFTP)\n");
  });

  it("says when it cannot compare, instead of passing", () => {
    expect(problems(sources(CONNECTORS, { STUB_PARTNERS_FAIL: "1" }))).toEqual([
      "cannot read the partners and the endpoints (api.partners, api.endpoints): where their files go is not checked",
    ]);
    expect(problems(sources({ endpoints: "none" }))[0]).toMatch(
      /^cannot work out where the files go from .*connectors\.json: /,
    );
  });

  it("names the partners whose interchanges start at 1, and those none can be sent to (#784)", () => {
    const run = check({
      STUB_NUMBERS: "full|10000|Sample\u001b[2J | Retail\nunset||Sample Wholesale\n",
    });
    expect(problems(run.out)).toEqual([
      "production, Sample[2J | Retail: the next interchange, number 10000, does not fit the digits of its reference: nothing can be sent (docs/console.md#numbers-of-the-interchanges)",
    ]);
    expect(run.out).toContain(
      "note     production, Sample Wholesale: nobody set the numbers of its interchanges, the first will be 1",
    );
    expect(run.status).toBe(1);
  });

  it("does not take numbers that it cannot read for numbers that are set", () => {
    expect(problems(check({ STUB_NUMBERS_FAIL: "1" }).out)).toEqual([
      "cannot read the numbers of the interchanges (api.reference_counters)",
    ]);
  });

  it("says when the alert settings or the connectors' file are missing or not valid", () => {
    rmSync(join(install, "config/alerts/alerts.json"));
    expect(problems(check().out)).toEqual([
      "no alert settings for production, neither saved on the console nor in ./config/alerts/alerts.json: nobody is told of a failed message (docs/operations.md#alerts)",
    ]);
    writeFileSync(join(install, "config/alerts/alerts.json"), '{"environments":{"test":{}}}');
    writeFileSync(join(install, "config/connectors/connectors.json"), "{ not json");
    expect(problems(check().out)).toEqual([
      "./config/alerts/alerts.json has no channel for production, or is not valid JSON (docs/operations.md#alerts)",
      "./config/connectors/connectors.json is not valid JSON",
    ]);
  });

  it("takes the alert settings saved on the console when the file has none", () => {
    rmSync(join(install, "config/alerts/alerts.json"));
    const run = check({ STUB_SAVED_ALERTS: "2|0" });
    expect(problems(run.out)).toEqual([]);
    expect(run.out).toContain(
      "ok       the alerts of production go to 2 channels (saved on the console)",
    );
  });

  it.each([
    [
      "with no channel, which turns the alerts off",
      { STUB_SAVED_ALERTS: "0|0" },
      "the alert settings of production saved on the console have no channel: they turn its alerts off, whatever ./config/alerts/alerts.json says (docs/operations.md#alerts)",
    ],
    [
      "that still send to the example's addresses",
      { STUB_SAVED_ALERTS: "1|1" },
      "the alert settings of production saved on the console still send to the example's addresses (example.org)",
    ],
    [
      "that cannot be read",
      { STUB_SAVED_FAILS: "1" },
      "cannot read the alert settings saved on the console (api.alert_settings)",
    ],
  ])("takes the alert settings saved on the console over the file's: %s", (_what, env, problem) => {
    const channels = [{ type: "email", to: ["a@b.invalid"] }];
    writeFileSync(
      join(install, "config/alerts/alerts.json"),
      JSON.stringify({ environments: { production: { channels } } }),
    );
    const run = check(env);
    expect(problems(run.out)).toEqual([problem]);
    const file = "ok       the alerts of production go to 1 channels (./config/alerts/alerts.json)";
    expect(run.out.includes(file)).toBe("STUB_SAVED_FAILS" in env);
  });

  it("asks for a gateway whose web admin is off, and lists its administrators to confirm", () => {
    const ready = check();
    expect(ready.out).toContain("ok       the gateway's web admin is off");
    expect(ready.out).toContain("[ ] the gateway's administrators are yours, every one: admin (");
    const on = check({ STUB_WEB_ADMIN: "1", STUB_SFTP_ADMINS: "admin, someone\n" });
    expect(problems(on.out)).toEqual([
      expect.stringMatching(/^the gateway's web admin is not off .*whoever reaches it first/),
    ]);
    expect(on.status).toBe(1);
    expect(on.out).toContain("are yours, every one: admin, someone (");
    const none = check({ STUB_SFTP_ADMINS: "\n" });
    expect(lines(none.out, "note")).toContainEqual(
      expect.stringContaining("the gateway has no administrator yet"),
    );
    expect(none.out).not.toContain("administrators are yours");
  });

  it("names the gateway's users that log in with a password or have no session limit", () => {
    writeFileSync(
      join(install, ".env"),
      "LIBREDI_SEAL_PUBLIC_KEY=p\nLIBREDI_SEAL_PRIVATE_KEYS=a\nSFTPGO_ADMIN_PASSWORD=x\n",
      {
        mode: 0o600,
      },
    );
    const run = check(
      {
        STUB_SFTP_USERS: gatewayUsers(
          "retail|0|1|2|1|0|1||0|0|",
          "wholesale|1|0|0|0|0|0||0|0|",
          "nobody|0|0|1|0|0|0||0|0|",
        ),
        STUB_ADMIN_PORT: "0.0.0.0:8090",
      },
      [],
    );
    expect(problems(run.out)).toEqual([
      "the gateway's admin API is published on 0.0.0.0:8090: keep it on 127.0.0.1 (docs/install.md#first-partner-over-sftp)",
      "wholesale can log in with a password: keys only, denying keyboard-interactive too (docs/install.md#first-partner-over-sftp)",
      "wholesale has no session limit: set its max_sessions (docs/install.md#first-partner-over-sftp)",
    ]);
    expect(run.out).toContain("note     nobody has no public key: it cannot log in");
    expect(run.out).toContain("note     SFTPGO_ADMIN_PASSWORD is still in .env");
    expect(run.out).toMatch(/3 problems to fix before real traffic\n$/);
    expect(run.status).toBe(1);
  });

  it("notes a gateway without users", () => {
    expect(check({ STUB_SFTP_USERS: "" }).out).toContain(
      "note     the gateway has no active user yet",
    );
  });

  it("says when it cannot read the gateway's users", () => {
    expect(problems(check({ STUB_SFTP_FAILS: "1" }).out)).toEqual([
      "cannot read the gateway's users (database sftpgo)",
    ]);
  });

  it("notes what the install left behind", () => {
    for (const file of ["first-admin-token", ".auth"])
      writeFileSync(join(install, file), "secret\n", { mode: 0o600 });
    const run = check();
    expect(run.out).toContain(
      "note     first-admin-token still holds a token: once you have one of your own, revoke it",
    );
    expect(run.out).toContain("note     .auth still holds a token");
    expect(run.out).not.toContain("secret\n");
    expect(run.status).toBe(0);
  });

  it("leaves the database's checks to check-stack.sh when PostgreSQL does not answer", () => {
    const run = check({ STUB_DB_DOWN: "1", STUB_STACK_DOWN: "1", STUB_ADMIN_PORT: "0.0.0.0:8090" });
    expect(problems(run.out)).toEqual([
      "check-stack.sh found what needs a person (above)",
      "the gateway's admin API is published on 0.0.0.0:8090: keep it on 127.0.0.1 (docs/install.md#first-partner-over-sftp)",
    ]);
    expect(run.out).toContain(
      "note     PostgreSQL does not answer (section 1): the alerts sent are not checked",
    );
    expect(run.out).toContain(
      "note     PostgreSQL does not answer (section 1): partners, flows and tokens",
    );
    expect(run.out).toContain(
      "note     PostgreSQL does not answer (section 1): the gateway's users",
    );
    expect(run.status).toBe(1);
  });

  it("reads a relative --backups from where it is run, and counts a port published twice once", () => {
    const run = check(
      {
        STUB_PS_JSON: JSON.stringify({
          Service: "api",
          Publishers: [
            { URL: "0.0.0.0", TargetPort: 8080, PublishedPort: 8080, Protocol: "tcp" },
            { URL: "::", TargetPort: 8080, PublishedPort: 8080, Protocol: "tcp" },
          ],
        }),
      },
      ["--backups", "backups"],
      folder,
    );
    expect(problems(run.out)).toEqual([
      "api is published on port 8080 of every address: Docker passes the host's firewall; bind it to 127.0.0.1 (docs/operations.md#before-exposing-the-stack)",
    ]);
    expect(run.out).toContain("ok       the newest backup, libredi-2030-10-14, is encrypted");
    expect(problems(check({ STUB_PS_FAILS: "1" }).out)).toEqual([
      "cannot list the published ports (docker compose ps)",
    ]);
  });

  it("names the files of tokens and secrets that others can read, and the bootstrap token left", () => {
    chmodSync(join(install, "config/secrets/sftpgo-api-key"), 0o644);
    writeFileSync(join(install, ".sftpgo-auth"), "Authorization: Bearer x\n", { mode: 0o644 });
    writeFileSync(
      join(install, ".env"),
      "LIBREDI_SEAL_PUBLIC_KEY=p\nLIBREDI_SEAL_PRIVATE_KEYS=k\nLIBREDI_ADMIN_TOKEN=libredi_a_b\n",
      {
        mode: 0o600,
      },
    );
    const run = check({}, []);
    expect(problems(run.out)).toEqual([
      "./config/secrets/sftpgo-api-key, which holds a token or a secret, is readable by others (mode 644): chmod 600 it",
      ".sftpgo-auth, which holds a token or a secret, is readable by others (mode 644): chmod 600 it",
    ]);
    expect(run.out).toContain(
      "note     LIBREDI_ADMIN_TOKEN, the bootstrap token, is still in .env",
    );
    expect(run.out).not.toContain("libredi_a_b");
  });

  it("wants every published image to run by the digest whose signature install.sh checked", () => {
    const images = ["API", "CONNECTORS", "MCP", "POSTGRES", "PROXY", "TRANSLATOR", "WEB", "WORKER"];
    const withDigests = (names: string[]) => {
      const digests = names.map((name) => `LIBREDI_DIGEST_${name}=@sha256:${"0".repeat(64)}`);
      writeFileSync(
        join(install, ".env"),
        [
          "LIBREDI_SEAL_PUBLIC_KEY=p",
          "LIBREDI_SEAL_PRIVATE_KEYS=k",
          "COMPOSE_FILE=compose.yaml:compose.images.yaml:compose.override.yaml",
          ...digests,
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      return check({}, []);
    };
    const checked = withDigests(images);
    expect(problems(checked.out)).toEqual([]);
    expect(checked.out).toContain("ok       the images run by the digests whose signatures");
    // Installed with --skip-signatures, or by an install.sh that did not check them.
    expect(problems(withDigests(images.filter((name) => name !== "WEB")).out)).toEqual([
      "images that run by their tag, whose signatures install.sh did not check: web (run install.sh again, without --skip-signatures: docs/install.md#signatures)",
    ]);
  });

  it("strips C1 and bidirectional characters of what the database says, and notes risky permissions", () => {
    const run = check({
      STUB_SENDERS: "test|Sample\u009b2J\u202e Retail|no identifiers|add the identifier\n",
      STUB_SFTP_USERS: gatewayUsers(
        "retail|0|1|2|1|0|1||0|0|delete",
        "wholesale|0|2|4|0|0|1||0|0|chmod,delete",
      ),
    });
    expect(run.out).toContain("note     test, Sample2J Retail: no identifiers");
    expect(run.out).not.toMatch(/[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/);
    expect(run.out).toContain("note     retail may delete: no more than a partner needs");
    expect(run.out).toContain("note     wholesale may chmod,delete: no more than a partner needs");
    expect(problems(run.out)).toEqual([]);
  });

  it("says when the gateway has no sweeper", () => {
    const { sweep: _, ...noSweep } = CONNECTORS.sftpGateway;
    writeFileSync(
      join(install, "config/connectors/connectors.json"),
      JSON.stringify({ ...CONNECTORS, sftpGateway: noSweep }),
    );
    expect(problems(check().out)).toEqual([
      "no sweeper (sftpGateway.sweep of ./config/connectors/connectors.json): a file whose hook call failed stays in in/ unseen (docs/sftp-gateway.md#files-left-in-in)",
    ]);
  });

  it("says when the sweeper's key and its account are missing", () => {
    rmSync(join(install, "config/secrets/sftpgo-api-key"));
    const noAccount = check({ STUB_SFTP_USERS: `${homed("retail|0|1|2|1|0|1||0|0|")}\n` });
    expect(problems(noAccount.out)).toEqual([
      "the sweeper's API key /etc/libredi/secrets/sftpgo-api-key is not in ./config/secrets: create it (docs/sftp-gateway.md#files-left-in-in)",
      "the sweeper's account libredi-sweeper is not an active user of the gateway with what it needs: a file whose hook call fails is never sent again (scripts/sftp-gateway.sh sweeper)",
    ]);
    expect(noAccount.out).toContain(
      "note     the sweeper looks at wholesale, which is no active user of the gateway",
    );
    expect(noAccount.out).not.toContain("let the sweeper send again");
  });

  it("names what is wrong with the sweeper's account, its users' folders and its last sweep", () => {
    const wide = `${READY["STUB_SFTP_USERS"]?.replace("/srv/sftpgo||", "/srv/sftpgo|*|")}`;
    expect(problems(check({ STUB_SFTP_USERS: wide }).out)).toEqual([
      "the sweeper's account libredi-sweeper may *, which it does not need, in the folders of every partner (scripts/sftp-gateway.sh sweeper)",
    ]);
    const elsewhere = check({
      STUB_SFTP_USERS: `${READY["STUB_SFTP_USERS"]?.replace("/srv/sftpgo/wholesale", "/srv/sftpgo/data/wholesale")}`,
      STUB_UNSWEPT: "1",
    });
    expect(problems(elsewhere.out)).toEqual([
      "the home folder of wholesale is not /srv/sftpgo/wholesale, where the sweeper looks for its files (docs/sftp-gateway.md#the-sweepers-account)",
      "its last sweep could not look at 1 users: docker compose logs connectors | grep SFTPGO_ says why (docs/runbook.md#libredisftpgatewayusersnotswept)",
    ]);
    expect(check({ STUB_UNSWEPT: "" }).out).toContain(
      "note     no figure of the connectors' last sweep of the gateway",
    );
  });

  it("names a user that may overwrite in in/, and rules of another version", () => {
    const run = check({
      STUB_SFTP_USERS: gatewayUsers("retail|0|1|2|1|0|1||1|1|", "wholesale|0|2|4|0|0|1||0|0|"),
      STUB_SFTP_RULES: "0",
    });
    expect(problems(run.out)).toEqual([
      "retail may overwrite in in/: its next file of the same name replaces one that waits there, which is then lost (scripts/sftp-gateway.sh user retail)",
      "the gateway's rules are not those of this version: a file whose hook call fails stays in in/, where the next one of its name meets it (scripts/sftp-gateway.sh rules)",
    ]);
    expect(run.out).toContain("note     retail may make folders in in/, where nothing looks");
    expect(run.out).toMatch(/2 problems to fix before real traffic\n$/);
  });

  it("notes what can fill the gateway's disk: no quota, files of any size, nothing deleted", () => {
    const run = check({
      STUB_SFTP_USERS: gatewayUsers("retail|0|1|2|1|0|1||0|0||0|0", "wholesale|0|2|4|1|0|1||0|0|"),
      STUB_SFTP_CLEANING: "0",
    });
    expect(problems(run.out)).toEqual([
      "1 users have a quota, and nothing deletes the files of in/.processed, which count in it: once it is full, their uploads are refused (scripts/sftp-gateway.sh rules --keep-processed <days>)",
    ]);
    expect(run.out).toContain("note     retail has no quota: what it sends can fill the disk");
    expect(run.out).toContain("note     retail may send files of any size");
    expect(run.out).not.toContain("wholesale has no quota");
    const unlimited = check({
      STUB_SFTP_USERS: gatewayUsers(
        "retail|0|1|2|1|0|1||0|0||0|1",
        "wholesale|0|2|4|1|0|1||0|0||0|1",
      ),
      STUB_SFTP_CLEANING: "0",
    });
    expect(problems(unlimited.out)).toEqual([]);
    expect(unlimited.out).toContain(
      "note     the files of in/.processed stay on the gateway for ever",
    );
  });

  it("names a user of the gateway the sweeper is not told of", () => {
    const run = check({
      STUB_SFTP_USERS: gatewayUsers(
        "retail|0|1|2|1|0|1||0|0|",
        "wholesale|0|2|4|1|0|1||0|0|",
        "forgotten|0|1|2|1|0|1||0|0|",
      ),
    });
    expect(problems(run.out)).toEqual([
      "the sweeper does not look at forgotten: a file of it whose hook call fails waits for ever (sftpGateway.endpoints, or sweep.users, of connectors.json)",
    ]);
  });

  it("checks that each user lets the sweeper act as it, when the sweeper has no account", () => {
    const { account: _, ...sweep } = CONNECTORS.sftpGateway.sweep;
    writeFileSync(
      join(install, "config/connectors/connectors.json"),
      JSON.stringify({ ...CONNECTORS, sftpGateway: { ...CONNECTORS.sftpGateway, sweep } }),
    );
    const users = (...rows: string[]) => rows.map((row) => `${homed(row)}\n`).join("");
    const run = check({
      STUB_SFTP_USERS: users("retail|0|1|2|1|1|0||0|0|", "wholesale|0|1|2|1|0|0||0|0|"),
    });
    expect(problems(run.out)).toEqual([
      "wholesale does not let the sweeper act as it (filters.allow_api_key_auth): its files left in in/ are never sent again",
    ]);
    expect(run.out).toContain("note     the sweeper has no account of its own");
    expect(run.out).toContain("note     retail may connect from the addresses it has only");
    expect(run.out).toContain("files whose hook call failed, for 1 users");

    const denied = check({
      STUB_SFTP_USERS: users(
        "retail|0|1|2|1|1|1||0|0|",
        "wholesale|0|1|2|1|1|0|download,rename_files|0|0|",
      ),
    });
    expect(problems(denied.out)).toEqual([
      "retail denies the login method password, which SFTPGo applies to the sweeper's API key too: deny password-over-SSH and keyboard-interactive instead (docs/sftp-gateway.md#files-left-in-in)",
      "wholesale lacks download,rename_files on /in, which the sweeper needs to send a file left there again (docs/sftp-gateway.md#files-left-in-in)",
    ]);
  });

  it("checks the sealing key pair of the secrets, and notes flow folders left in .env", () => {
    writeFileSync(
      join(install, ".env"),
      "LIBREDI_SEAL_PUBLIC_KEY=pub\nLIBREDI_SEAL_PRIVATE_KEYS=2030-12:Zq7sealvalue\nLIBREDI_MASTER_KEYS=old\nLIBREDI_FLOW_FOLDERS=orders\n",
    );
    let run = check({}, []);
    expect(problems(run.out)).toEqual([]);
    expect(run.out).toContain(
      "ok       the sealing key pair of the endpoints' secrets is set in .env",
    );
    expect(run.out).toContain("note     LIBREDI_MASTER_KEYS is still in .env");
    expect(run.out).toContain("[ ] a copy of LIBREDI_SEAL_PRIVATE_KEYS (.env)");
    expect(run.out).toContain(
      "note     LIBREDI_FLOW_FOLDERS is in .env, and the worker no longer reads it",
    );
    expect(run.out).not.toContain("Zq7sealvalue");

    writeFileSync(join(install, ".env"), "LIBREDI_SEAL_PUBLIC_KEY=pub\n");
    run = check({}, []);
    expect(problems(run.out)).toEqual([
      "only half of the sealing key pair is in .env (LIBREDI_SEAL_PUBLIC_KEY and LIBREDI_SEAL_PRIVATE_KEYS): scripts/init-env.sh adds it (docs/operations.md#the-sealing-keys-of-the-secrets)",
    ]);
  });

  it("takes the failed messages of test as notes, not as a go-live problem", () => {
    const run = check({ STUB_STACK_TEST: "1" });
    expect(problems(run.out)).toEqual([]);
    expect(run.out).toContain("    note     test: 2 failed messages wait for a person");
    expect(run.out).not.toContain("problems need a person");
    expect(run.out).toContain("ok       check-stack.sh: nothing needs a person outside test");
    expect(run.status).toBe(0);
    const both = check({ STUB_STACK_TEST: "1", STUB_STACK_DOWN: "1" });
    expect(problems(both.out)).toEqual(["check-stack.sh found what needs a person (above)"]);
    expect(both.status).toBe(1);
  });

  it("checks no gateway when the stack has none, and stops on a wrong option", () => {
    const run = check({ STUB_SERVICES: "postgres migrate api worker" });
    expect(run.out).toContain("note     no SFTP gateway in this stack");
    expect(run.status).toBe(0);

    const wrong = check({}, ["--frobnicate"]);
    expect(wrong.status).toBe(2);
    expect(wrong.err).toContain("unknown argument --frobnicate");
    expect(check({}, ["--backups", join(folder, "missing")]).status).toBe(2);
  });
});
