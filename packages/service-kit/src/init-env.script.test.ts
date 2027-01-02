import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { afterAll, beforeEach, describe, expect, it } from "vitest";

/*
 * scripts/init-env.sh, in a folder that has only the files it reads: the .env it makes, what a
 * second run keeps, and a run that is stopped anywhere in between.
 */

const root = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const folder = mkdtempSync(join(tmpdir(), "libredi-init-env-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

let n = 0;
let dir = "";
beforeEach(() => {
  n += 1;
  dir = join(folder, `installation-${n}`);
  for (const path of [
    "scripts/init-env.sh",
    ".env.example",
    "services/connectors/connectors.compose.json",
    "infra/observability/alertmanager/alertmanager.example.yml",
  ]) {
    cpSync(join(root, path), join(dir, path));
  }
});

function run(path = process.env["PATH"] ?? "") {
  const result = spawnSync("sh", [join(dir, "scripts/init-env.sh")], {
    encoding: "utf8",
    cwd: folder,
    env: { PATH: path, HOME: folder },
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
const env = (): Record<string, string> =>
  Object.fromEntries(
    readFileSync(join(dir, ".env"), "utf8")
      .split("\n")
      .filter((line) => /^[A-Z]/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
/** What the services cannot start, or cannot be signed in to, without. */
const SECRETS = [
  "POSTGRES_PASSWORD",
  "LIBREDI_API_DB_PASSWORD",
  "LIBREDI_WORKER_DB_PASSWORD",
  "LIBREDI_CONNECTORS_DB_PASSWORD",
  "LIBREDI_ADMIN_TOKEN",
  "CONNECTORS_API_SECRET",
  "LIBREDI_SEAL_PRIVATE_KEYS",
];
const mode = (path: string) => statSync(join(dir, path)).mode & 0o777;

describe.skipIf(process.getuid?.() === 0)("scripts/init-env.sh", () => {
  it("makes a .env with every secret, for its owner only, and prints none", () => {
    const result = run();
    expect([result.status, result.err]).toEqual([0, ""]);
    const made = env();
    for (const name of SECRETS) {
      expect(made[name]?.length, name).toBeGreaterThanOrEqual(32);
      expect(result.out).not.toContain(made[name]);
    }
    expect(new Set(SECRETS.map((name) => made[name])).size).toBe(SECRETS.length);
    expect(made["LIBREDI_ADMIN_TOKEN"]).toMatch(/^libredi_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    expect(mode(".env")).toBe(0o600);
    for (const path of ["config", "config/secrets", "data/archive"]) expect(mode(path)).toBe(0o700);
    expect(readdirSync(dir).filter((name) => name.startsWith(".env"))).toEqual([
      ".env",
      ".env.example",
    ]);
  });

  it("changes nothing when it runs again", () => {
    expect(run().status).toBe(0);
    const before = readFileSync(join(dir, ".env"), "utf8");
    writeFileSync(join(dir, "config/connectors/connectors.json"), '{"mine": true}\n');
    const again = run();
    expect([again.status, again.err]).toEqual([0, ""]);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, "config/connectors/connectors.json"), "utf8")).toContain("mine");
  });

  it("adds what an earlier version's .env lacks, and keeps what it has", () => {
    writeFileSync(join(dir, ".env"), "POSTGRES_PASSWORD=kept\nLIBREDI_API_DB_PASSWORD=\nMINE=1");
    const result = run();
    expect(result.status).toBe(0);
    const made = env();
    expect([made["POSTGRES_PASSWORD"], made["MINE"]]).toEqual(["kept", "1"]);
    expect(made["LIBREDI_API_DB_PASSWORD"]?.length).toBe(48);
    expect(mode(".env")).toBe(0o600);
  });

  it("gives a copy of .env.example its password of PostgreSQL too", () => {
    cpSync(join(dir, ".env.example"), join(dir, ".env"));
    expect(run().status).toBe(0);
    expect(env()["POSTGRES_PASSWORD"]?.length).toBe(48);
  });

  it("makes no .env with a secret it could not make", () => {
    const bin = join(folder, "no-od");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "od"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "od"), 0o755);
    const result = run(`${bin}:${process.env["PATH"] ?? ""}`);
    expect(result.status).toBe(1);
    expect(result.err).toContain("Could not make POSTGRES_PASSWORD");
    expect(readdirSync(dir).filter((name) => name.startsWith(".env"))).toEqual([".env.example"]);
  });

  // `mv` puts each setting in place: a run is stopped at the first one, at the second... up to the
  // last, which gives the file its name.
  it("leaves no .env when it is stopped while it makes one, and the next run makes it whole", () => {
    const bin = join(folder, "bin");
    mkdirSync(bin, { recursive: true });
    const count = join(folder, "count");
    writeFileSync(
      join(bin, "mv"),
      `#!/bin/sh\necho x >>"${count}"\n[ "$(wc -l <"${count}")" -ne "$(cat "${count}.stop")" ] || { kill -TERM "$PPID"; exit 1; }\nexec /bin/mv "$@"\n`,
    );
    chmodSync(join(bin, "mv"), 0o755);
    const path = `${bin}:${process.env["PATH"] ?? ""}`;
    let stops = 0;
    for (let stop = 1; ; stop += 1) {
      expect(stop).toBeLessThan(40);
      writeFileSync(count, "");
      writeFileSync(`${count}.stop`, String(stop));
      const result = run(path);
      if (result.status === 0) break;
      stops += 1;
      expect(existsSync(join(dir, ".env")), `stopped at ${stop}`).toBe(false);
      expect(readdirSync(dir).filter((name) => name.startsWith(".env"))).toEqual([".env.example"]);
    }
    expect(stops).toBeGreaterThanOrEqual(SECRETS.length);
    const made = env();
    for (const name of SECRETS) expect(made[name], name).not.toBe("");
  });
});
