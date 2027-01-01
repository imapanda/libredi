import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * scripts/support-bundle.sh in a folder laid out as an installation, with a stand-in for docker that
 * answers from files, and runs the redaction with this machine's Node.js on the files that the script
 * mounts. A secret of every kind the product handles, the names of partners and pieces of documents
 * are planted in every place the script reads; none may be in what it writes. The real stack is
 * covered by hand.
 */
vi.setConfig({ testTimeout: 60_000 });

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-support-bundle-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
const bin = join(folder, "bin");
mkdirSync(bin);
// A folder with a space in its name, and a quote.
const install = join(folder, "my libredi's");
const world = join(folder, "world");
const out = join(folder, "out");

/** Of the right shape, and made here: no file of the repository holds a secret. */
const key = (seed: string, bytes = 32) =>
  Buffer.from(seed.repeat(bytes).slice(0, bytes)).toString("base64");
const PLANTED = {
  databasePassword: "0f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a6978",
  ownerPassword: "1a2b3c4d5e6f70811a2b3c4d5e6f70811a2b3c4d5e6f7081",
  serviceSecret: "99aa88bb77cc66dd99aa88bb77cc66dd99aa88bb77cc66dd99aa88bb77cc66dd",
  sealPrivateKey: key("seal-Private-9"),
  oldSealPrivateKey: key("old-seal-Key-4"),
  masterKey: key("master-Key-77"),
  bootstrapToken: `libredi_0123456789abcdef_${"bC4".repeat(15).slice(0, 43)}`,
  adminToken: `libredi_fedcba9876543210_${"dE5".repeat(15).slice(0, 43)}`,
  intakeToken: `libredi_00112233aabbccdd_${"fG6".repeat(15).slice(0, 43)}`,
  // Nothing knows this one: a partner sent it, or somebody else's installation.
  unknownToken: `libredi_ffeeddccbbaa0099_${"hJ7".repeat(15).slice(0, 43)}`,
  partnerPassword: "tulip-9",
  sshKey: "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAE",
  ageKey: `AGE-SECRET-${"KEY-1"}${"Q".repeat(58)}`,
  hookSecret: "whsec-correct-horse-battery",
  sftpgoApiKey: "3xampleApiKey.Zq8Lw2",
  overrideSecret: "only-in-the-override-81",
  // Compose writes its $ twice and quotes it: what the services log is the value itself.
  quotedSecret: `it's-$5-"zone"`,
  relayPassword: "relay-pass-of-alertmanager",
  relayFile: "password-alone-in-its-file",
  blockSecret: "second-line-of-a-block",
  jwt: `eyJ${"hbGciOi1".repeat(3)}.${"eyJzdWIi".repeat(3)}.${"SflKxwRJ".repeat(3)}`,
  sealed: `lsec2.k2.${"aB3".repeat(14)}.${"xY9".repeat(14)}`,
} as const;
const PEOPLE = {
  partner: "Zanzibar Supplies",
  gln: "9520000000011",
  vat: "FR40303265045",
  fileWords: "Quillfeather and sons 4711",
  endpoint: "zanzibar-sftp",
  sftpUser: "zanzibar",
  host: "sftp.zanzibar.test",
  webhookPath: "T024/B99/hook-path",
  email: "orders@zanzibar.test",
  address: "203.0.113.77",
  domain: "edi.pilot.test",
  file: "PO-7781-zanzibar.edi",
  flow: "zanzibar-orders",
} as const;
const DOCUMENT =
  "UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+IC1'UNH+1+ORDERS:D:96A:UN'LIN+1++5410000000018:EN'PRI+AAA:12.50'";

writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
echo "$*" >>"$WORLD/argv"
case "$*" in
  "run --rm "*) ;;
  "version") [ -z "\${STUB_DOCKER_DOWN:-}" ]; exit ;;
  "version "*) echo "Docker: 28.5.1 (client), 28.5.1 (engine)"; exit ;;
  "compose version --short") echo 2.40.3; exit ;;
  "compose config")
    [ -z "\${STUB_BAD_ENV:-}" ] || { echo "$STUB_BAD_ENV" >&2; exit 1; }
    cat "$WORLD/stack.yaml"; exit ;;
  "compose ps --all --quiet api") echo id-api; exit ;;
  "compose ps --all --format "*) cat "$WORLD/ps"; exit ;;
  "compose ps --quiet") echo id-api; exit ;;
  "stats "*) echo "NAME CPU %"; exit ;;
  "inspect "*) echo sha256:image-of-the-api; exit ;;
  "image inspect "*) [ -z "\${STUB_NO_IMAGE:-}" ]; exit ;;
  "compose logs "*)
    for service; do :; done
    [ ! -f "$WORLD/$service.log" ] || cat "$WORLD/$service.log"
    [ "$service" != "\${STUB_CUT:-}" ] ; exit ;;
  *" psql "*)
    sql=$(cat)
    [ -z "\${STUB_DB_DOWN:-}" ] || exit 2
    case "$sql" in
      *api.partner_identifiers*) cat "$WORLD/names" ;;
      *"FROM users"*) echo "sftp-user|${PEOPLE.sftpUser}" ;;
      *"Messages by environment"*) cat "$WORLD/figures"; [ -z "\${STUB_FIGURES_CUT:-}" ] ;;
      *) echo "unexpected query" >&2; exit 9 ;;
    esac; exit ;;
  *) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
# docker run: the mounts are copied under a folder that stands for the root of the container.
jail=$(mktemp -d "$WORLD/jail.XXXXXX")
trap 'chmod -R u+w "$jail"; rm -rf "$jail"' EXIT
shift
while [ "$1" != --entrypoint ]; do
  case "$1" in
    --mount)
      source=\${2#type=bind,source=}; source=\${source%%,target=*}
      target=\${2#*,target=}; target=\${target%,readonly}
      mkdir -p "$jail\${target%/*}"
      if [ -d "$source" ]; then mkdir -p "$jail$target"; cp -R "$source/." "$jail$target/"; else cp "$source" "$jail$target"; fi
      shift 2 ;;
    *) shift ;;
  esac
done
shift 4
[ -z "\${STUB_HANG_AT:-}" ] || [ "$1" != "$STUB_HANG_AT" ] || exec sleep 30
[ -z "\${STUB_BROKEN:-}" ] || [ "$1" != "$STUB_BROKEN" ] || { echo "TypeError: broken" >&2; exit 1; }
[ -z "\${STUB_LEAK:-}" ] || [ "$1" != text ] || { cat; exit; }
case "$1" in scan) set -- scan "$jail$2" ;; esac
SUPPORT_KNOWN="$jail/known" node "$jail/redact/src/main.ts" "$@"
`,
);
chmodSync(join(bin, "docker"), 0o755);

const json = (...lines: Record<string, unknown>[]) =>
  `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
const secrets = Object.values(PLANTED).join(" ");
// The words of a file name are known by the path they end, and not alone in a sentence.
const people = Object.values(PEOPLE)
  .filter((value) => value !== PEOPLE.fileWords)
  .join(" ");

beforeEach(() => {
  for (const path of [install, world, out]) rmSync(path, { recursive: true, force: true });
  for (const path of [
    world,
    out,
    join(install, "scripts"),
    join(install, "packages/support-bundle"),
    join(install, "config/connectors"),
    join(install, "config/secrets"),
    join(install, "config/alerts"),
    join(install, "config/alertmanager"),
  ]) {
    mkdirSync(path, { recursive: true });
  }
  copyFileSync(join(root, "scripts/support-bundle.sh"), join(install, "scripts/support-bundle.sh"));
  for (const name of ["package.json", "src"]) {
    cpSync(
      join(root, "packages/support-bundle", name),
      join(install, "packages/support-bundle", name),
      { recursive: true },
    );
  }
  writeFileSync(
    join(install, "scripts/diagnose.sh"),
    `#!/bin/sh\necho "$*" >"$WORLD/diagnose.args"\ncat "$WORLD/diagnosis"\nexit 1\n`,
  );
  chmodSync(join(install, "scripts/diagnose.sh"), 0o755);
  writeFileSync(
    join(world, "diagnosis"),
    `fail  endpoint production/${PEOPLE.endpoint}: The server refused the credentials (authentication, AUTHENTICATION_FAILED) -> check the user\nfail  https: https://${PEOPLE.domain}: curl: (60) expired\nwarn  storage: the archive volume is 85% full\n${secrets}\n`,
  );
  writeFileSync(
    join(install, ".env"),
    [
      `POSTGRES_PASSWORD=${PLANTED.ownerPassword}`,
      `LIBREDI_API_DB_PASSWORD=${PLANTED.databasePassword}`,
      `LIBREDI_ADMIN_TOKEN="${PLANTED.bootstrapToken}"`,
      `CONNECTORS_API_SECRET=${PLANTED.serviceSecret}`,
      `LIBREDI_SEAL_PRIVATE_KEYS=2027-01:${PLANTED.sealPrivateKey},2026-01:${PLANTED.oldSealPrivateKey}`,
      `LIBREDI_MASTER_KEYS=k1:${PLANTED.masterKey}`,
      `LIBREDI_DOMAIN=${PEOPLE.domain}`,
      "LIBREDI_VERSION=1.2.3",
      "LIBREDI_PORT=8080",
      "",
    ].join("\n"),
  );
  writeFileSync(join(install, "first-admin-token"), `${PLANTED.adminToken}\n`);
  writeFileSync(join(install, "config/secrets/intake-token"), PLANTED.intakeToken);
  writeFileSync(join(install, "config/secrets/zanzibar-password"), `${PLANTED.partnerPassword}\n`);
  writeFileSync(join(install, "config/secrets/hook"), PLANTED.hookSecret);
  writeFileSync(join(install, "config/secrets/sftpgo-api-key"), PLANTED.sftpgoApiKey);
  writeFileSync(
    join(install, "config/secrets/zanzibar-key"),
    `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n${PLANTED.sshKey}\n-----END OPENSSH ${"PRIVATE"} KEY-----\n`,
  );
  writeFileSync(
    join(install, "config/connectors/connectors.json"),
    JSON.stringify({
      archiveDir: "/var/lib/libredi/archive",
      endpoints: [
        {
          name: PEOPLE.endpoint,
          kind: "sftp",
          sftp: {
            host: PEOPLE.host,
            user: "libredi-at-zanzibar",
            password: { file: "/etc/libredi/secrets/zanzibar-password" },
          },
          poll: { interval: "1m", dir: "/out/zanzibar" },
        },
        {
          name: "erp-hook",
          kind: "webhook",
          webhook: {
            url: `https://hooks.zanzibar.test/${PEOPLE.webhookPath}`,
            secret: { file: "/etc/libredi/secrets/hook" },
          },
        },
      ],
    }),
  );
  writeFileSync(
    join(install, "config/alerts/alerts.json"),
    JSON.stringify({
      environments: {
        production: {
          failed: true,
          channels: [{ type: "email", to: [PEOPLE.email], endpoint: "ops" }],
        },
      },
    }),
  );
  writeFileSync(
    join(install, "config/alertmanager/alertmanager.yml"),
    `global:\n  smtp_auth_password: '${PLANTED.relayPassword}'\nreceivers:\n  - webhook_configs:\n      - url: https://chat.zanzibar.test/hooks/9f3c7a21\n`,
  );
  writeFileSync(join(install, "config/alertmanager/smtp-password"), `${PLANTED.relayFile}\n`);
  writeFileSync(
    join(install, "compose.override.yaml"),
    `services:\n  worker:\n    mem_limit: 1g\n    environment:\n      PARTNER_SECRET: ${PLANTED.overrideSecret}\n`,
  );
  writeFileSync(
    join(world, "stack.yaml"),
    [
      "name: libredi",
      "services:",
      "  api:",
      "    environment:",
      `      LIBREDI_DATABASE_URL: postgres://libredi_api_login:${PLANTED.databasePassword}@postgres:5432/libredi`,
      `      CONNECTORS_API_SECRET: ${PLANTED.serviceSecret}`,
      "    image: ghcr.io/imapanda/libredi-api:1.2.3",
      "  connectors:",
      "    image: ghcr.io/imapanda/libredi-connectors:1.2.3",
      "  postgres:",
      "    image: ghcr.io/imapanda/libredi-postgres:1.2.3",
      "  proxy-tls:",
      "    environment:",
      `      LIBREDI_DOMAIN: ${PEOPLE.domain}`,
      "  sftp-gateway:",
      "    image: drakkan/sftpgo:v2",
      "  worker:",
      "    environment:",
      `      PARTNER_SECRET: ${PLANTED.overrideSecret}`,
      "      BLOCK_SECRET: |-",
      "        first line of the block",
      `        ${PLANTED.blockSecret}`,
      `      QUOTED_SECRET: '${PLANTED.quotedSecret.replaceAll("$", "$$$$").replaceAll("'", "''")}'`,
      "networks:",
      "  db:",
      "    name: libredi_db",
      "",
    ].join("\n"),
  );
  writeFileSync(join(world, "ps"), "SERVICE STATE\napi running\n");
  writeFileSync(
    join(world, "names"),
    `partner|${PEOPLE.partner}\nidentifier|${PEOPLE.gln}\nendpoint|${PEOPLE.endpoint}\nflow|${PEOPLE.flow}\nhost|${PEOPLE.host}\n`,
  );
  writeFileSync(
    join(world, "figures"),
    " environment | state | messages \n production | failed | 12 \n",
  );
  const own = json(
    {
      time: "2030-10-14T02:00:00.000Z",
      level: "info",
      msg: "job done",
      service: "worker",
      messageId: "018f3a2b-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
      queue: "messages",
      durationMs: 14,
    },
    {
      level: "error",
      msg: `a message that quotes ${secrets} and ${people}`,
      endpoint: PEOPLE.endpoint,
      error: DOCUMENT,
      fileName: PEOPLE.file,
      errorCode: "TIMEOUT",
    },
    {
      level: "debug",
      msg: DOCUMENT,
      stack: secrets,
      [PEOPLE.sftpUser]: PLANTED.unknownToken,
      price: 12.5,
    },
    {
      level: 30,
      req: {
        method: "POST",
        url: `/messages?fileName=${PEOPLE.file}&token=${PLANTED.unknownToken}`,
        remoteAddress: PEOPLE.address,
      },
    },
  );
  for (const service of ["api", "worker", "connectors", "proxy-tls", "sftp-gateway"]) {
    writeFileSync(
      join(world, `${service}.log`),
      `${own}Error: cannot read ${DOCUMENT}\n    at parse (file:///app/dist/main.js:12:5)\n${secrets}\n${people}\n`,
    );
  }
  // As SFTPGo writes what it could not do, with the name that the partner gave its file.
  appendFileSync(
    join(world, "sftp-gateway.log"),
    `${JSON.stringify({ level: "error", sender: "sftpd", message: `error renaming /srv/sftpgo/data/in/ORDERS ${PEOPLE.fileWords}.edi -> /srv/x: permission denied, ${PEOPLE.vat}` })}\n`,
  );
  writeFileSync(
    join(world, "postgres.log"),
    `2030-10-14 02:00:00.000 UTC [7] ERROR:  duplicate key value violates unique constraint "partners_name_key"\n2030-10-14 02:00:00.000 UTC [7] DETAIL:  Key (name)=(${PEOPLE.partner}) already exists.\n2030-10-14 02:00:00.000 UTC [7] STATEMENT:  ALTER ROLE libredi PASSWORD '${PLANTED.ownerPassword}' ${DOCUMENT}\n${secrets}\n`,
  );
});

function bundle(args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync(
    "sh",
    [join(install, "scripts/support-bundle.sh"), "--out", out, ...args],
    {
      cwd: folder,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: folder,
        TMPDIR: world,
        WORLD: world,
        ...env,
      },
    },
  );
  return { status: result.status, out: result.stdout, err: result.stderr };
}
/** The files of the bundle written, by their path in it. */
function contents(): Record<string, string> {
  const archive = readdirSync(out).find((name) => name.endsWith(".tar.gz"));
  if (archive === undefined) return {};
  const into = join(world, "unpacked");
  mkdirSync(into);
  const run = spawnSync("tar", ["-xzf", join(out, archive), "-C", into]);
  expect(run.status).toBe(0);
  const top = join(into, archive.replace(/\.tar\.gz$/, ""));
  return Object.fromEntries(
    readdirSync(top, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path.slice(top.length + 1), readFileSync(path, "utf8")]),
  );
}

describe("scripts/support-bundle.sh", () => {
  it("holds no planted secret, name or document, in any spelling, in any file", () => {
    const run = bundle();
    expect(
      run.err
        .split("\n")
        .filter(
          (l) =>
            l !== "" &&
            !l.startsWith("support-bundle: the") &&
            !l.startsWith("support-bundle: checking"),
        ),
    ).toEqual([]);
    expect(run.status).toBe(0);
    const files = contents();
    expect(Object.keys(files).sort()).toEqual([
      "README.txt",
      "config/alerts.json",
      "config/compose.override.yaml",
      "config/connectors.json",
      "config/env.txt",
      "containers.txt",
      "diagnosis.txt",
      "figures.txt",
      "logs/api.log",
      "logs/connectors.log",
      "logs/postgres.log",
      "logs/proxy-tls.log",
      "logs/sftp-gateway.log",
      "logs/worker.log",
      "versions.txt",
    ]);
    const all = Object.entries(files)
      .map(([name, text]) => `${name}\n${text}`)
      .join("\n");
    for (const [what, secret] of Object.entries(PLANTED)) {
      for (const spelling of [
        secret,
        JSON.stringify(secret).slice(1, -1),
        encodeURIComponent(secret),
        Buffer.from(secret).toString("base64").replace(/=+$/, ""),
        Buffer.from(secret).toString("hex"),
      ]) {
        expect(all.toLowerCase().includes(spelling.toLowerCase()), `${what} is in the bundle`).toBe(
          false,
        );
      }
    }
    for (const [what, value] of Object.entries(PEOPLE)) {
      expect(all.toLowerCase().includes(value.toLowerCase()), `${what} is in the bundle`).toBe(
        false,
      );
    }
    expect(all).not.toMatch(/zanzibar|UNOA|5410000000018|12\.50/i);
  });

  it("keeps what helps: states, codes, ids, versions, and one pseudonym for a name everywhere", () => {
    bundle(["--backups", world, "--skip-endpoints"]);
    const files = contents();
    expect(files["logs/worker.log"]).toContain(
      '{"time":"2030-10-14T02:00:00.000Z","level":"info","msg":"job done","service":"worker","messageId":"018f3a2b-1c2d-7e3f-8a4b-5c6d7e8f9a0b","queue":"messages","durationMs":14}',
    );
    expect(files["logs/worker.log"]).toContain('"errorCode":"TIMEOUT"');
    expect(files["logs/api.log"]).toContain("    at parse (file:///app/dist/main.js:12:5)");
    expect(files["logs/postgres.log"]).toContain('violates unique constraint "partners_name_key"');
    expect(files["config/env.txt"]).toContain("LIBREDI_VERSION=1.2.3\nLIBREDI_PORT=8080\n");
    expect(files["config/env.txt"]).toContain("POSTGRES_PASSWORD=[set]");
    expect(files["config/compose.override.yaml"]).toContain("    mem_limit: 1g");
    expect(files["figures.txt"]).toContain("production | failed | 12");
    const names = readFileSync(
      join(out, readdirSync(out).find((n) => n.endsWith(".names")) as string),
      "utf8",
    );
    const pseudonym = /^(\[endpoint-\d+\])\tzanzibar-sftp$/m.exec(names)?.[1] as string;
    expect(files["diagnosis.txt"]).toContain(
      `endpoint production/${pseudonym}: The server refused`,
    );
    expect(files["logs/connectors.log"]).toContain(`"endpoint":"${pseudonym}"`);
    expect(files["config/connectors.json"]).toContain(`"name": "${pseudonym}"`);
    expect(readFileSync(join(world, "diagnose.args"), "utf8")).toBe(
      `--skip-endpoints --backups ${world}\n`,
    );
  });

  it("writes two files for the caller only, and leaves nothing else behind", () => {
    const run = bundle();
    const written = readdirSync(out).sort();
    expect(written).toEqual([
      expect.stringMatching(/^libredi-support-\d{8}T\d{6}Z\.names$/),
      expect.stringMatching(/^libredi-support-\d{8}T\d{6}Z\.tar\.gz$/),
    ]);
    for (const name of written) expect(statSync(join(out, name)).mode & 0o777).toBe(0o600);
    expect(run.out).toContain("read it before you send it");
    expect(readdirSync(world).filter((name) => /^(tmp|jail)\./.test(name))).toEqual([]);
    // No secret on a command line, where every user of the machine reads it.
    const argv = readFileSync(join(world, "argv"), "utf8");
    for (const secret of Object.values(PLANTED)) expect(argv).not.toContain(secret);
    expect(argv).toContain("--network none --read-only --cap-drop ALL");
    // Without it, the signal of a time limit does not stop Node.js, process 1 of its container.
    expect(argv.match(/^run --rm --init --interactive /gm)?.length).toBe(
      argv.match(/^run /gm)?.length,
    );
  });

  it("writes no bundle when the last look finds something, and says where", () => {
    const run = bundle([], { STUB_LEAK: "1" });
    expect(run.status).toBe(1);
    expect(run.err).toMatch(/^diagnosis\.txt:1: a secret or a name of this installation$/m);
    expect(run.err).toContain("no bundle was written");
    for (const secret of Object.values(PLANTED)) expect(run.err + run.out).not.toContain(secret);
    expect(readdirSync(out)).toEqual([]);
  });

  it("writes no bundle when something could not be redacted", () => {
    const run = bundle([], { STUB_BROKEN: "yaml" });
    expect(run.status).toBe(1);
    expect(run.err).toContain(
      "could not be redacted, so there is no bundle: config/compose.override.yaml",
    );
    expect(readdirSync(out)).toEqual([]);
  });

  it("is made without the database, and says what that changes", () => {
    expect(bundle([], { STUB_DB_DOWN: "1" }).status).toBe(0);
    const files = contents();
    expect(files["figures.txt"]).toBeUndefined();
    expect(files["README.txt"]).toContain("The database did not answer");
    // The names come from connectors.json, and the fields of the list do the rest.
    expect(files["logs/worker.log"]).not.toMatch(/sftp\.zanzibar|zanzibar-sftp|9520000000011/);
  });

  it("tells a last look that broke from one that found something", () => {
    const run = bundle([], { STUB_BROKEN: "scan" });
    expect(run.status).toBe(1);
    expect(run.err).toContain("TypeError: broken");
    expect(run.err).toContain("the last check did not end (1), so there is no bundle");
    expect(run.err).not.toContain("still hold something");
    expect(readdirSync(out)).toEqual([]);
  });

  it("leaves no half-made bundle when it is stopped", () => {
    const script = join(install, "scripts/support-bundle.sh");
    const run = spawnSync("timeout", ["--signal", "TERM", "6", "sh", script, "--out", out], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
        HOME: folder,
        TMPDIR: world,
        WORLD: world,
        STUB_HANG_AT: "names",
      },
    });
    expect(run.status).toBe(124);
    expect(readdirSync(out)).toEqual([]);
  });

  it("says that the counts were cut short, and keeps those it has", () => {
    expect(bundle([], { STUB_FIGURES_CUT: "1" }).status).toBe(0);
    const files = contents();
    expect(files["figures.txt"]).toContain("production | failed | 12");
    expect(files["README.txt"]).toContain("figures.txt is cut short");
  });

  it("is made on a host and for a partner whose names are words of the bundle", () => {
    writeFileSync(
      join(world, "names"),
      "partner|support\npartner|Bundle\nendpoint|folder\nidentifier|200\ntoken|LIBREDI\n",
    );
    const run = bundle();
    expect(run.status, run.err).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)("does not start when a secret cannot be read", () => {
    chmodSync(join(install, "config/secrets/hook"), 0o000);
    const run = bundle();
    expect(run.status).toBe(1);
    expect(run.err).toMatch(/you cannot read .*config\/secrets\/hook : run this as their owner/);
  });

  it("says when the logs of a service were cut short", () => {
    expect(bundle([], { STUB_CUT: "worker" }).status).toBe(0);
    expect(contents()["README.txt"]).toContain(
      "The logs of worker could not be read to their end.",
    );
  });

  it("explains what it needs, and refuses a wrong option before anything runs", () => {
    expect(bundle([], { STUB_DOCKER_DOWN: "1" })).toMatchObject({
      status: 1,
      err: expect.stringContaining("Docker does not answer"),
    });
    expect(bundle([], { STUB_NO_IMAGE: "1" })).toMatchObject({
      status: 1,
      err: expect.stringContaining("docker compose pull api"),
    });
    // The error of Compose can end with the value it could not read.
    const unread = bundle([], { STUB_BAD_ENV: `invalid format\n${PLANTED.partnerPassword}` });
    expect(unread.status).toBe(1);
    expect(unread.err).toContain("send what scripts/diagnose.sh says");
    expect(unread.err).not.toContain(PLANTED.partnerPassword);
    rmSync(join(world, "argv"));
    for (const args of [
      ["--nope"],
      ["--since"],
      ["--since", "1h; rm"],
      ["--tail", "all"],
      ["--tail", "0"],
      ["--tail", "100001"],
      ["--out", "/nowhere"],
      ["--backups", "/nowhere"],
    ]) {
      const run = bundle(args);
      expect(run.status, args.join(" ")).toBe(2);
      expect(run.err).toMatch(/^support-bundle: /);
    }
    expect(existsSync(join(world, "argv"))).toBe(false);
    expect(bundle(["--help"])).toMatchObject({
      status: 0,
      out: expect.stringContaining("--since           how far back"),
    });
    expect(readdirSync(out)).toEqual([]);
  });
});
