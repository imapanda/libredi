import { readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  draftOf,
  type EndpointKind,
  emptyRow,
  heldSecrets,
  KNOWN_SETTINGS,
  missingForTest,
  type Row,
  type Settings,
  type SettingsDraft,
  settingsOf,
  shownValue,
  storedSecrets,
} from "./settings.ts";

const { cases: CASES } = JSON.parse(
  readFileSync(
    join(process.cwd(), "../../packages/contracts/src/secret-setting-cases.json"),
    "utf8",
  ),
) as {
  cases: { settings: Record<string, unknown>; held: string | null; address?: true }[];
};

const row = (fields: Partial<Row>): Row => ({ ...emptyRow(), ...fields });
const others = (...rows: Partial<Row>[]): SettingsDraft => ({ known: {}, others: rows.map(row) });

/** What is saved of settings read from the api and not changed. */
function unchanged(kind: EndpointKind, settings: Settings): unknown {
  const read = settingsOf(kind, draftOf(kind, settings));
  return "settings" in read ? read.settings : read.problem;
}

describe("the settings of an endpoint", () => {
  it("gives the connectors the types they decode: a number, a reference to a secret (#587)", () => {
    const draft: SettingsDraft = {
      known: {
        host: row({ name: "host", value: " sftp.example.com " }),
        port: row({ name: "port", type: "number", value: "2222" }),
        user: row({ name: "user", value: "edi" }),
        password: row({ name: "password", type: "secret", source: "stored", value: "password" }),
        hostKeyFingerprint: row({ name: "hostKeyFingerprint", value: "SHA256:abc (ED25519)" }),
        dir: row({ name: "dir", value: "" }),
      },
      others: [
        row({ name: "hostKeyAlgorithms", type: "json", value: '["ssh-ed25519"]' }),
        row({ name: "timeout", value: "10s" }),
        row({}),
      ],
    };
    expect(settingsOf("sftp-remote", draft)).toEqual({
      settings: {
        host: "sftp.example.com",
        port: 2222,
        user: "edi",
        password: { stored: "password" },
        hostKeyFingerprint: "SHA256:abc (ED25519)",
        hostKeyAlgorithms: ["ssh-ed25519"],
        timeout: "10s",
      },
    });
  });

  it("gives back what the api has when nothing is changed, whatever its settings", () => {
    const secret = fc.oneof(
      fc.record({ stored: fc.constantFrom("password", "privateKey") }),
      fc.record({ env: fc.constantFrom("SFTP_PASSWORD", "HOOK_SECRET") }),
      fc.record({ file: fc.constantFrom("/run/secrets/a", "/etc/libredi/secrets/b") }),
    );
    const plain = fc.oneof(
      fc.string(),
      fc.double({ noNaN: true, noDefaultInfinity: true }).filter((n) => !Object.is(n, -0)),
      fc.boolean(),
      fc.constant(null),
      fc.array(fc.string()),
      fc.dictionary(fc.constantFrom("a", "b"), fc.integer()),
    );
    const known = fc.record(
      {
        host: fc.domain(),
        port: fc.integer({ min: 1, max: 65_535 }),
        user: fc.constantFrom("edi", "partner"),
        password: secret,
        dir: fc.constantFrom("/in", "out"),
        tls: fc.constantFrom("explicit", "implicit", "starttls", "none"),
        maxFileBytes: fc.integer({ min: 1 }),
        // Named like a secret, and none: the api takes a yes or no.
        requirePassword: fc.boolean(),
      },
      { requiredKeys: [] },
    );
    // Names of other settings, none of which is a secret's.
    const extra = fc.dictionary(
      fc.constantFrom("timeout", "allowHttp", "tokenUrl", "url", "x y"),
      plain,
      { noNullPrototype: true },
    );
    const kinds = Object.keys(KNOWN_SETTINGS) as EndpointKind[];
    fc.assert(
      fc.property(fc.constantFrom(...kinds), known, extra, (kind, first, second) => {
        // A known text is trimmed: no generated value of `url` is a known setting with spaces.
        const url = typeof second["url"] === "string" ? { url: second["url"].trim() || "x" } : {};
        const settings = { ...first, ...second, ...url } as Settings;
        expect(unchanged(kind, settings)).toEqual(settings);
      }),
    );
  });

  it("repairs a number an earlier form saved as text, and keeps what it cannot read", () => {
    expect(unchanged("sftp-remote", { port: "2222", maxFileBytes: "2097152" })).toEqual({
      port: 2222,
      maxFileBytes: 2_097_152,
    });
    expect(unchanged("ftp-remote", { port: "ftp", tls: "later" })).toEqual({
      port: "ftp",
      tls: "later",
    });
  });

  it("never puts the value of a secret in the page, and asks for its name instead", () => {
    const draft = draftOf("sftp-remote", { password: "hunter2", apiToken: "s3cret" });
    expect(JSON.stringify(draft)).not.toMatch(/hunter2|s3cret/);
    expect(settingsOf("sftp-remote", draft)).toEqual({
      problem: { reason: "secretName", name: "password", row: "password" },
    });
    // Inside an object too, from before the api refused it: emptied, and to be named.
    const nested = draftOf("as2", { proxy: { host: "p", password: "hunter2" }, list: [1] });
    expect(JSON.stringify(nested)).not.toContain("hunter2");
    expect(settingsOf("as2", nested)).toEqual({
      problem: { reason: "secret", name: "password", row: 0 },
    });
  });

  it("does not set a known text that is blank, as the connectors read an empty one", () => {
    expect(unchanged("local-folder", { dir: "  " })).toEqual({});
  });

  it.each<[string, Partial<Row>, object]>([
    ["a secret's value as text", { name: "apiToken", value: "x" }, { reason: "secret" }],
    [
      "a secret's value inside an object",
      { name: "proxy", type: "json", value: '{"user":"a","password":"x"}' },
      { reason: "secret", name: "password" },
    ],
    [
      "a secret without its name",
      { name: "token", type: "secret", value: " " },
      { reason: "secretName" },
    ],
    ["a number without one", { name: "retries", type: "number" }, { reason: "number" }],
    ["JSON that is not", { name: "list", type: "json", value: "[1," }, { reason: "json" }],
    ["a value without a name", { value: "x" }, { reason: "noName", name: "" }],
  ])("refuses %s, naming the setting", (_, fields, problem) => {
    expect(settingsOf("as2", others(fields))).toEqual({
      problem: { name: fields.name, row: 0, ...problem },
    });
  });

  it("refuses a setting given twice, among the others or as a known one", () => {
    const twice = (row: number) => ({ problem: { reason: "twice", name: "host", row } });
    const host = { name: "host", value: "a" };
    // A row left empty is ignored, and does not shift the place of the next ones.
    expect(settingsOf("as2", others(host, {}, host))).toEqual(twice(2));
    expect(settingsOf("sftp-remote", { known: { host: row(host) }, others: [row(host)] })).toEqual(
      twice(0),
    );
  });

  it("leaves out the known settings of another kind, chosen before this one", () => {
    const known = { dir: row({ name: "dir", value: "/in" }), user: row({ value: "edi" }) };
    expect(settingsOf("local-folder", { known, others: [] })).toEqual({ settings: { dir: "/in" } });
    // "explicit" is a choice of FTP, which a mailbox does not have.
    const tls = { tls: row({ name: "tls", value: "explicit" }) };
    expect(settingsOf("ftp-remote", { known: tls, others: [] })).toEqual({
      settings: { tls: "explicit" },
    });
    expect(settingsOf("mailbox", { known: tls, others: [] })).toEqual({ settings: {} });
  });

  // The api's tests run the same settings through its own check (services/api, configuration).
  it.each(CASES)("refuses the value of a secret as the api does: $settings", (one) => {
    const [found] = heldSecrets(one.settings);
    expect(found?.name ?? null).toBe(one.held);
    if (one.held !== null) expect(found?.reason).toBe(one.address ? "address" : "secret");
    const saved = unchanged("http-webhook", one.settings as Settings);
    // What is not refused is saved as it was; what is refused is said of the same setting.
    if (one.held === null) expect(saved).toEqual(one.settings);
    else expect(saved).toMatchObject({ row: expect.anything() });
  });

  it("shows a secret by its place, and no address with its password", () => {
    expect(shownValue(row({ type: "secret", source: "env", value: "PW" }))).toBe('{"env": "PW"}');
    expect(shownValue(row({ value: "https://edi:x@example.com" }))).toBe("…");
    expect(shownValue(row({ value: "sftp.example.com" }))).toBe("sftp.example.com");
  });

  it("finds the stored secrets the settings name, at any depth", () => {
    expect(
      storedSecrets({
        password: { stored: "password" },
        other: { env: "X" },
        proxies: [{ password: { stored: "proxy" } }],
        note: { stored: "a", more: 1 },
      }),
    ).toEqual(["password", "proxy"]);
  });

  it("says what a connection test still needs", () => {
    expect(missingForTest("sftp-remote", { host: "a", privateKey: { stored: "key" } })).toEqual([
      ["user"],
      ["hostKeyFingerprint", "knownHostsFile"],
    ]);
    expect(missingForTest("local-folder", { dir: "/in" })).toEqual([]);
    expect(missingForTest("as2", {})).toEqual([]);
  });
});
