import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * scripts/sftp-gateway.sh against a stand-in for SFTPGo's REST API: what it creates and what it
 * updates, the keys it keeps or replaces, what it refuses, and that it prints no secret. What its
 * rules, account and users do on SFTPGo itself is scripts/test-sftp-intake.sh (CI: connectors).
 */
const root = new URL("../../..", import.meta.url).pathname;
const folder = mkdtempSync(join(tmpdir(), "libredi-sftp-gateway-"));
const secrets = join(folder, "config/secrets");
const PASSWORD = 'fict"itious\\admin';
const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFictitious partner@retail.invalid";

type Body = Record<string, unknown> & {
  name?: string;
  username?: string;
  user?: string;
  status?: number;
};
let objects: Map<string, Body>;
let calls: string[];
let server: Server;
let refuse: string | undefined;
let made = 0;

/** SFTPGo's API, what the script uses of it: collections of objects, by their names. */
function sftpgo() {
  return createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const answer = (status: number, value: unknown) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      const url = (request.url ?? "").replace("/api/v2/", "");
      const path = url.split("?")[0] ?? "";
      if (path === "token") {
        const basic = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString("base64")}`;
        if (request.headers.authorization !== basic) return answer(401, {});
        return answer(200, { access_token: "token-of-the-test" });
      }
      if (request.headers.authorization !== "Bearer token-of-the-test") return answer(401, {});
      calls.push(`${request.method} ${url}`);
      if (refuse !== undefined && `${request.method} ${path}` === refuse) {
        return answer(400, { message: "Validation error", error: "a fictitious reason" });
      }
      const [collection] = path.split("/");
      if (path.endsWith("/scan")) return answer(202, { message: "Scan started" });
      if (request.method === "POST") {
        const value = JSON.parse(body) as Body;
        if (collection === "apikeys") {
          made += 1;
          const id = `newkey${made}`;
          objects.set(`apikeys/${id}`, {
            id,
            ...(value.user === undefined ? {} : { user: value.user }),
          });
          return answer(201, { key: `${id}.secret${made}` });
        }
        objects.set(`${collection}/${value.username ?? value.name}`, value);
        return answer(201, value);
      }
      if (!path.includes("/")) {
        const listed = [...objects].filter(([name]) => name.startsWith(`${path}/`));
        return answer(
          200,
          listed.map(([, object]) => object),
        );
      }
      if (!objects.has(path)) return answer(404, { message: "Not Found" });
      if (request.method === "PUT") objects.set(path, JSON.parse(body) as Body);
      if (request.method === "DELETE") objects.delete(path);
      return answer(200, objects.get(path) ?? {});
    });
  });
}

/** Runs the script: asynchronously, as the API it calls is in this process. */
function run(...args: string[]) {
  return runWith({}, ...args);
}
function runWith(environment: Record<string, string>, ...args: string[]) {
  const address = server.address() as AddressInfo;
  return new Promise<{ status: number | null; out: string; err: string }>((resolve) => {
    const child = spawn("sh", [join(folder, "scripts/sftp-gateway.sh"), ...args], {
      env: {
        PATH: process.env["PATH"] ?? "",
        SFTPGO_API: `http://127.0.0.1:${address.port}/api/v2`,
        SFTPGO_EXEC: "echo ran:",
        ...environment,
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (status) => resolve({ status, out, err }));
  });
}

beforeAll(async () => {
  server = sftpgo();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterAll(() => {
  server.close();
  rmSync(folder, { recursive: true, force: true });
});
beforeEach(() => {
  objects = new Map();
  calls = [];
  refuse = undefined;
  rmSync(join(folder, "config"), { recursive: true, force: true });
  for (const dir of ["scripts", "infra/sftpgo", "config/secrets"]) {
    mkdirSync(join(folder, dir), { recursive: true });
  }
  for (const file of ["scripts/sftp-gateway.sh", "infra/sftpgo/upload-rule.json"]) {
    copyFileSync(join(root, file), join(folder, file));
  }
  writeFileSync(join(folder, ".env"), `SFTPGO_ADMIN_PASSWORD='${PASSWORD}' # until step 5\n`);
  writeFileSync(join(secrets, "sftpgo-hook-password"), "hook-password-of-the-test\n");
  writeFileSync(join(folder, "retail.pub"), `${PUBLIC_KEY}\n`);
});

describe("scripts/sftp-gateway.sh", () => {
  it("creates the rules, then updates them: the actions before the rules, with the hook's password", async () => {
    const first = await run("rules", "--hook", "http://connectors:9999/hooks/sftpgo/upload");
    expect(first.err).toBe("");
    expect(first.status).toBe(0);
    const posted = calls.filter((call) => call.startsWith("POST"));
    expect(posted.lastIndexOf("POST eventactions")).toBeLessThan(posted.indexOf("POST eventrules"));
    expect(objects.get("eventactions/libredi-intake")).toMatchObject({
      options: {
        http_config: {
          endpoint: "http://connectors:9999/hooks/sftpgo/upload",
          password: { status: "Plain", payload: "hook-password-of-the-test" },
        },
      },
    });

    calls = [];
    const again = await run("rules");
    expect(again.status).toBe(0);
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
    expect(calls.filter((call) => call.startsWith("PUT"))).toHaveLength(posted.length);
    expect(first.out + again.out).not.toContain("hook-password");
  });

  it("deletes the old files of in/.processed when asked, for every user but the sweeper", async () => {
    await run("rules");
    expect(objects.has("eventrules/libredi-clean-processed")).toBe(false);
    const set = await run("rules", "--keep-processed", "30");
    expect(set.err).toBe("");
    expect(set.out).toContain("The files of in/.processed are deleted 30 days after");
    expect(objects.get("eventactions/libredi-clean-processed")).toMatchObject({
      type: 8,
      options: { retention_config: { folders: [{ path: "/in/.processed", retention: 720 }] } },
    });
    expect(objects.get("eventrules/libredi-clean-processed")).toMatchObject({
      status: 1,
      trigger: 3,
      conditions: {
        schedules: [{ hour: "3", day_of_week: "*", day_of_month: "*", month: "*" }],
        options: { names: [{ pattern: "libredi-sweeper", inverse_match: true }] },
      },
      // Then the quota of each user is counted again: what the connectors write in out/ is not.
      actions: [{ name: "libredi-clean-processed" }, { name: "libredi-count-files" }],
    });
    expect(objects.get("eventactions/libredi-count-files")).toMatchObject({ type: 5 });
    expect(objects.has("eventrules/libredi-clean-out")).toBe(false);
    await run("rules"); // it stays when nothing is said of it
    expect(objects.has("eventrules/libredi-clean-processed")).toBe(true);
  });

  it("stops deleting them when asked, and refuses what is not a number of days", async () => {
    for (const name of ["eventrules", "eventactions"]) {
      objects.set(`${name}/libredi-clean-processed`, { name: "libredi-clean-processed" });
    }
    const out = await run("rules", "--keep-out", "90"); // on its own, an hour before the other
    expect(out.out).toContain("The files of out are deleted 90 days after");
    expect(objects.get("eventactions/libredi-clean-out")).toMatchObject({
      options: { retention_config: { folders: [{ path: "/out", retention: 2160 }] } },
    });
    expect(objects.get("eventrules/libredi-clean-out")).toMatchObject({
      conditions: { schedules: [{ hour: "2" }] },
    });
    await run("rules", "--keep-processed", "0");
    expect(objects.has("eventrules/libredi-clean-out")).toBe(true);
    expect(objects.has("eventrules/libredi-clean-processed")).toBe(false);
    expect(objects.has("eventactions/libredi-clean-processed")).toBe(false);
    for (const days of ["-1", "30d", "030", "1000000"]) {
      expect((await run("rules", "--keep-processed", days)).status, days).toBe(1);
      expect((await run("rules", "--keep-out", days)).status, days).toBe(1);
    }
  });

  it("makes the sweeper's account and its key, kept by a second run, in a file of its owner only", async () => {
    const first = await run("sweeper");
    expect(first.err).toBe("");
    expect(first.status).toBe(0);
    const key = readFileSync(join(secrets, "sftpgo-api-key"), "utf8");
    expect(key).toMatch(/^newkey\d+\.secret\d+$/);
    expect(statSync(join(secrets, "sftpgo-api-key")).mode & 0o777).toBe(0o600);
    expect(objects.get("users/libredi-sweeper")).toMatchObject({
      home_dir: "/srv/sftpgo",
      permissions: {
        "/": ["list"],
        "/*/in": ["list", "download", "rename_files", "create_dirs"],
        "/*/out": ["list", "download", "upload", "rename_files", "delete_files"],
      },
      filters: { allow_api_key_auth: true, denied_protocols: ["SSH", "FTP", "DAV"] },
    });
    const again = await run("sweeper");
    expect(again.status).toBe(0);
    expect(readFileSync(join(secrets, "sftpgo-api-key"), "utf8")).toBe(key);
    expect(first.out + again.out).not.toContain(key.split(".")[1]);
  });

  it("replaces a key that is not the account's, and deletes it from the gateway", async () => {
    writeFileSync(join(secrets, "sftpgo-api-key"), "oldkey.oldsecret\n", { mode: 0o600 });
    objects.set("apikeys/oldkey", { id: "oldkey" });
    const replaced = await run("sweeper");
    expect(replaced.status).toBe(0);
    expect(objects.has("apikeys/oldkey")).toBe(false);
    expect(readFileSync(join(secrets, "sftpgo-api-key"), "utf8")).toMatch(/^newkey/);
    expect(replaced.out).toContain("is deleted from the gateway");

    // Refused, the new key leaves the old one in its place, in the file and on the gateway.
    writeFileSync(join(secrets, "sftpgo-api-key"), "oldkey.oldsecret\n");
    objects.set("apikeys/oldkey", { id: "oldkey" });
    refuse = "POST apikeys";
    const refused = await run("sweeper");
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("HTTP 400, Validation error: a fictitious reason");
    expect(objects.has("apikeys/oldkey")).toBe(true);
    expect(readFileSync(join(secrets, "sftpgo-api-key"), "utf8")).toBe("oldkey.oldsecret\n");
  });

  it("makes a new key when asked, and leaves no other key of the account", async () => {
    await run("sweeper");
    const first = readFileSync(join(secrets, "sftpgo-api-key"), "utf8");
    objects.set("apikeys/another", { id: "another", user: "erp" });
    // A key of the earlier guide, left by a run whose last call failed: any run deletes it.
    objects.set("apikeys/left", { id: "left", name: "libredi-sweep" });
    expect((await run("sweeper")).out).toContain("its key");
    expect(objects.has("apikeys/left")).toBe(false);
    expect(readFileSync(join(secrets, "sftpgo-api-key"), "utf8")).toBe(first);
    // The addresses an operator gave the account stay.
    const account = objects.get("users/libredi-sweeper");
    objects.set("users/libredi-sweeper", {
      ...account,
      filters: { ...(account?.["filters"] as object), allowed_ip: ["192.0.2.7/32"] },
    });
    const changed = await run("sweeper", "--new-key");
    expect(changed.err).toBe("");
    expect(objects.get("users/libredi-sweeper")).toMatchObject({
      filters: { allow_api_key_auth: true, allowed_ip: ["192.0.2.7/32"] },
    });
    const second = readFileSync(join(secrets, "sftpgo-api-key"), "utf8");
    expect(second).not.toBe(first);

    // The file removed first, as after a leak: the key it held goes too.
    rmSync(join(secrets, "sftpgo-api-key"));
    expect((await run("sweeper")).status).toBe(0);
    const third = readFileSync(join(secrets, "sftpgo-api-key"), "utf8").split(".")[0];
    const keys = [...objects.keys()].filter((name) => name.startsWith("apikeys/"));
    expect(keys.sort()).toEqual(["apikeys/another", `apikeys/${third}`]);
  });

  it("keeps what the sweeper needs of a user while it has no account, and says so", async () => {
    mkdirSync(join(folder, "config/connectors"));
    const connectors = (sweep: unknown) =>
      writeFileSync(
        join(folder, "config/connectors/connectors.json"),
        JSON.stringify({ sftpGateway: { username: "sftpgo", sweep } }),
      );
    connectors({ url: "http://sftp-gateway:8080" });
    const before = await run("user", "retail", "--key", "retail.pub");
    expect(before.status).toBe(0);
    expect(before.out).toContain("the sweeper still acts as retail");
    expect(objects.get("users/retail")).toMatchObject({
      permissions: {
        "/in": ["list", "upload", "rename_files", "download", "create_dirs"],
        // SFTPGo takes the deepest folder that matches: in/.waiting and in/.processed are here.
        "/in/*": ["list", "download", "rename_files"],
      },
      filters: {
        allow_api_key_auth: true,
        denied_login_methods: ["password-over-SSH", "keyboard-interactive"],
      },
    });
    connectors({ url: "http://sftp-gateway:8080", account: "libredi-sweeper" });
    const after = await run("user", "retail");
    expect(after.out).not.toContain("still acts as");
    expect(objects.get("users/retail")).toMatchObject({
      permissions: { "/in": ["list", "upload", "rename_files"], "/in/*": ["list"] },
      filters: {
        allow_api_key_auth: false,
        denied_login_methods: ["password", "password-over-SSH", "keyboard-interactive"],
      },
    });
  });

  it("locks out no partner that logs in with a password, and turns it off with its first key", async () => {
    const user = { username: "retail", status: 1, home_dir: "/srv/sftpgo/retail" };
    const before = { ...user, has_password: true, permissions: { "/": ["*"] } };
    const denied = () => {
      const filters = objects.get("users/retail")?.["filters"] ?? {};
      return (filters as Record<string, unknown>)["denied_login_methods"];
    };
    objects.set("users/retail", before);
    // The gateway takes keys only: the password is of no use, and the user is left as it is.
    const refused = await run("user", "retail");
    expect(refused.status).toBe(1);
    expect(refused.err).toContain("retail has no public key, and could not log in");
    expect(objects.get("users/retail")).toEqual(before);

    const passwords = { LIBREDI_SFTP_PASSWORD_LOGIN: "true" };
    const kept = await runWith(passwords, "user", "retail");
    expect(kept.status).toBe(0);
    expect(kept.out).toContain("still logs in with its password");
    expect(denied()).toEqual(["keyboard-interactive"]);
    expect(objects.get("users/retail")).toMatchObject({
      permissions: { "/in": ["list", "upload", "rename_files"] },
    });
    const keyed = await runWith(passwords, "user", "retail", "--key", "retail.pub");
    expect(keyed.out).not.toContain("password");
    expect(denied()).toContain("password-over-SSH");

    objects.set("users/retail", user); // neither a password nor a key
    expect((await runWith(passwords, "user", "retail")).status).toBe(1);
    expect((await run("user", "retail", "--disable")).status).toBe(0);
    expect((await run("user", "retail")).status).toBe(0); // it stays disabled
    expect((await run("user", "retail", "--enable")).status).toBe(1);
  });

  it("creates a user that overwrites nothing and logs in with its key only, with its folders", async () => {
    const created = await run(
      "user",
      "retail",
      "--key",
      "retail.pub",
      "--address",
      "198.51.100.10/32",
    );
    expect(created.err).toBe("");
    expect(created.status).toBe(0);
    expect(objects.get("users/retail")).toEqual({
      username: "retail",
      status: 1,
      home_dir: "/srv/sftpgo/retail",
      max_sessions: 2,
      public_keys: [PUBLIC_KEY],
      permissions: {
        "/": ["list"],
        "/in": ["list", "upload", "rename_files"],
        "/in/*": ["list"],
        "/out": ["list", "download", "delete_files"],
      },
      filters: {
        allow_api_key_auth: false,
        denied_login_methods: ["password", "password-over-SSH", "keyboard-interactive"],
        allowed_ip: ["198.51.100.10/32"],
        max_upload_file_size: 50 * 1024 * 1024,
      },
    });
    expect(created.out).toContain(
      "ran: mkdir -p /srv/sftpgo/retail/in/.processed /srv/sftpgo/retail/in/.waiting /srv/sftpgo/retail/in/.rejected /srv/sftpgo/retail/out",
    );
    expect(created.out).toContain("The user retail is created: 1 public key(s), 2 session(s)");
  });

  it("tightens a user of an earlier version, keeping its key, its addresses and the rest", async () => {
    objects.set("users/retail", {
      username: "retail",
      status: 1,
      home_dir: "/srv/sftpgo/retail",
      max_sessions: 4,
      public_keys: [PUBLIC_KEY],
      quota_size: 1000,
      permissions: { "/": ["*"] },
      filters: {
        allow_api_key_auth: true,
        allowed_ip: ["198.51.100.10/32"],
        max_upload_file_size: 9,
      },
    });
    expect((await run("user", "retail")).status).toBe(0);
    expect(objects.get("users/retail")).toMatchObject({
      status: 1,
      max_sessions: 4,
      public_keys: [PUBLIC_KEY],
      quota_size: 1000,
      permissions: { "/": ["list"], "/in": ["list", "upload", "rename_files"], "/in/*": ["list"] },
      filters: {
        allow_api_key_auth: false,
        allowed_ip: ["198.51.100.10/32"],
        max_upload_file_size: 9,
      },
    });
    expect(calls).toContain("PUT users/retail");

    const quota = await run("user", "retail", "--quota", "5");
    expect(quota.out).toContain("5 GB at most");
    expect(objects.get("users/retail")).toMatchObject({
      quota_size: 5_000_000_000,
      quota_files: 700_000,
      filters: { max_upload_file_size: 9 },
    });
    expect(calls).toContain("POST quotas/users/retail/scan");
    expect(quota.out).not.toContain("already holds");
    objects.set("users/retail", { ...objects.get("users/retail"), used_quota_size: 6_140_000_000 });
    const full = await run("user", "retail", "--quota", "5");
    expect(full.status).toBe(0);
    expect(full.out).toContain("retail already holds 6.2 GB in 0 files, its whole quota");
    expect((await run("user", "retail", "--quota", "7")).out).not.toContain("already holds");
    objects.set("users/retail", { ...objects.get("users/retail"), used_quota_files: 700_000 });
    expect((await run("user", "retail", "--quota", "7")).out).toContain("6.2 GB in 700000 files");
    expect((await run("user", "retail", "--quota", "0")).out).toContain("no quota");
    expect(objects.get("users/retail")?.["quota_files"]).toBe(0);
    expect(objects.get("users/retail")?.["quota_size"]).toBe(0);
    expect((await run("user", "retail", "--quota", "5GB")).status).toBe(1);

    // A leaked key: the user disabled, then given another one, its sessions closed each time.
    expect((await run("user", "retail", "--disable")).out).toContain("updated: disabled, 1 public");
    expect(objects.get("users/retail")?.status).toBe(0);
    writeFileSync(join(folder, "new.pub"), "ssh-ed25519 AAAANew partner@retail.invalid\n");
    expect((await run("user", "retail", "--key", "new.pub", "--enable")).status).toBe(0);
    expect(objects.get("users/retail")).toMatchObject({
      status: 1,
      public_keys: ["ssh-ed25519 AAAANew partner@retail.invalid"],
    });
    expect(calls.filter((call) => call === "PUT users/retail?disconnect=1")).toHaveLength(2);
  });

  it("refuses what would leave a user or the sweeper without what they need", async () => {
    const refusals: [string[], string][] = [
      [["user", "../retail", "--key", "retail.pub"], "a user's name has letters"],
      [["user", "libredi-sweeper", "--key", "retail.pub"], "is the sweeper's account"],
      [["user", "retail"], "no user retail yet: --key gives its public key"],
      [["user", "retail", "--key", "missing.pub"], "no public key in missing.pub"],
      [["user", "retail", "--sessions", "0", "--key", "retail.pub"], "--sessions is a number"],
      [["user", "retail", "--key", "private"], "is a private key: give the public one"],
      [["user", "moved"], "the home folder of moved is /srv/elsewhere/moved"],
    ];
    writeFileSync(join(folder, "private"), `-----BEGIN OPENSSH ${"PRIVATE"} KEY-----\n`);
    objects.set("users/moved", { username: "moved", home_dir: "/srv/elsewhere/moved" });
    for (const [args, reason] of refusals) {
      const refused = await run(...args);
      expect(refused.status, args.join(" ")).toBe(1);
      expect(refused.err).toContain(reason);
    }
    expect(objects.size).toBe(1);
    for (const args of [[], ["user"], ["users"], ["rules", "--hook"], ["sweeper", "now"]]) {
      expect((await run(...args)).status, args.join(" ")).toBe(2);
    }

    const plain = await runWith({ SFTPGO_API: "http://gateway.example/api/v2" }, "sweeper");
    expect(plain.status).toBe(1);
    expect(plain.err).toContain("goes over https, or to this machine only");

    writeFileSync(join(folder, ".env"), "SFTPGO_ADMIN_PASSWORD=another\n");
    const denied = await run("sweeper");
    expect(denied.status).toBe(1);
    expect(denied.err).toContain("refuses its administrator");
    rmSync(join(folder, ".env"));
    expect((await run("sweeper")).err).toContain("no SFTPGO_ADMIN_PASSWORD in .env");
    expect(existsSync(join(secrets, "sftpgo-api-key"))).toBe(false);
  });

  it("is a script a shell reads", () => {
    execFileSync("sh", ["-n", join(root, "scripts/sftp-gateway.sh")]);
  });
});
