import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { namesOfConnectors, redactEnv, redactJson, redactYaml, secretsOfUrl } from "./config.ts";
import { Known, type Name, secretsOf, secretsOfSetting } from "./known.ts";
import { redactLogLine, requestPath } from "./logs.ts";
import { scan } from "./scan.ts";
import { opaqueRuns, scrubText } from "./text.ts";

const SALT = "a salt made for one test";
const hex = (n: number, seed = "0f1e2d3c4b5a6978") => seed.repeat(Math.ceil(n / 16)).slice(0, n);
/** Secrets of the shape the product makes or takes, built here so that no file of the repository holds one. */
const PASSWORD = hex(48);
const SHORT = "zebra7";
const SEAL = `2027-01:${Buffer.from(hex(32)).toString("base64")}`;
const API_TOKEN = `libredi_${hex(16)}_${"aB3".repeat(15).slice(0, 43)}`;
const AGE = `AGE-SECRET-${"KEY-1"}${"Q".repeat(58)}`;
const PEM = [
  "-----BEGIN OPENSSH ",
  "PRIVATE KEY-----\n",
  "bG9yZW1JcHN1bTEyMw\n",
  "ZG9sb3JTaXRBbWV0OQ\n",
  "-----END OPENSSH ",
  "PRIVATE KEY-----",
].join("");
const NAMES: Name[] = [
  { kind: "partner", value: "Sample Retail" },
  { kind: "identifier", value: "9520000000011" },
  { kind: "endpoint", value: "retail-sftp" },
  { kind: "sftp-user", value: "retail" },
  { kind: "host", value: "sftp.retail.test" },
];
const known = new Known(
  [PASSWORD, SHORT, SEAL, API_TOKEN, AGE, PEM].flatMap(secretsOf),
  NAMES,
  SALT,
);

describe("the known values", () => {
  it("replaces a secret however it is written, and whatever surrounds it", () => {
    const base64 = Buffer.from(PASSWORD).toString("base64");
    for (const text of [
      PASSWORD,
      PASSWORD.toUpperCase(),
      `x${PASSWORD}y`,
      `postgres://libredi:${PASSWORD}@postgres:5432/libredi`,
      `the key ${SEAL.split(":")[1]} is wrong`,
      `token=${API_TOKEN};`,
      base64,
      Buffer.from(PASSWORD).toString("hex"),
      `password "${SHORT}" refused`,
      "bG9yZW1JcHN1bTEyMw",
    ]) {
      const shown = known.replace(text);
      expect(shown).toContain("[secret]");
      expect(known.has(shown)).toBe(false);
    }
    // A short password that is part of a longer word is another word.
    expect(known.replace("zebra75 zebra7s")).toBe("zebra75 zebra7s");
  });

  it("gives each name one pseudonym, the same everywhere, and keeps the longest of two names", () => {
    expect(
      known.replace("retail-sftp of SAMPLE RETAIL (9520000000011), as retail on sftp.retail.test"),
    ).toBe("[endpoint-1] of [partner-1] ([identifier-1]), as [sftp-user-1] on [host-1]");
    expect(known.pseudonyms.map(({ pseudonym, value }) => [pseudonym, value])).toContainEqual([
      "[endpoint-1]",
      "retail-sftp",
    ]);
  });

  it("leaves no known value in any text that holds one", () => {
    const values = [PASSWORD, API_TOKEN, AGE, ...NAMES.map((n) => n.value)];
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.constantFrom(...values),
            fc.string({ unit: "grapheme" }),
            fc.constantFrom(" ", "/", "=", '"', "İ", "İ"),
          ),
        ),
        (parts) => {
          const shown = known.replace(parts.join(" "));
          expect(known.has(shown)).toBe(false);
          for (const value of values)
            expect(shown.toLowerCase()).not.toContain(value.toLowerCase());
        },
      ),
    );
  });

  it("takes time that grows with the text, not with the number of names", () => {
    const many: Name[] = Array.from({ length: 20_000 }, (_, i) => ({
      kind: "partner",
      value: `Partner number ${i}`,
    }));
    const large = new Known([], many, SALT);
    const text = `message of Partner number 19999 received. ${"a line of a log that names nobody, partly. ".repeat(20_000)}`;
    const started = performance.now();
    expect(large.replace(text)).not.toContain("number 19999");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("never splits an address, a list of keys or a key file into words that everything holds", () => {
    expect(secretsOf(`postgres://libredi_api_login:${PASSWORD}@postgres:5432/libredi`)).toEqual([
      PASSWORD,
    ]);
    expect(secretsOf("")).toEqual([]);
    expect(secretsOf("abc")).toEqual([]);
    for (const choice of ["false", "1200", " on "]) expect(secretsOfSetting(choice)).toEqual([]);
    expect(secretsOfSetting("123456")).toEqual(["123456"]);
    expect(secretsOf(PEM)).toEqual(["bG9yZW1JcHN1bTEyMw", "ZG9sb3JTaXRBbWV0OQ"]);
  });
});

/** Nothing of this may be known: the patterns alone find it. */
const unknown = new Known([], [], SALT);

describe("free text", () => {
  it.each([
    ["a token", `refused ${API_TOKEN}`],
    ["a private key", `key ${PEM} end`],
    ["an age key", AGE],
    ["a bearer", "Authorization: Bearer abcdefgh12345678"],
    ["a basic credential", "authorization: Basic cmV0YWlsOnBhc3N3b3Jk"],
    ["an address with a password", "cannot reach ftp://retail:hunter22@files.retail.test/in"],
    ["a named password", 'password="correct horse"'],
    ["a named secret", "client_secret=abcd1234"],
    ["a sealed value", `lsec2.k2.${"aB3_".repeat(12)}.${"xY9-".repeat(12)}`],
    ["a JWT", `eyJ${"hbGciOi1".repeat(3)}.${"eyJzdWIi".repeat(3)}.${"SflKxwRJ".repeat(3)}`],
    ["a random key", Buffer.from(hex(32, "9f8e7d6c5b4a3f2e")).toString("base64")],
  ])("removes %s", (_, text) => {
    const shown = scrubText(unknown, text);
    expect(shown).toMatch(/\[secret\]|\[opaque\]/);
    for (const held of [
      "hunter22",
      "correct",
      "abcd1234",
      "abcdefgh",
      "cmV0YWls",
      "Q".repeat(20),
      "aB3_",
      "bG9y",
    ]) {
      expect(shown).not.toContain(held);
    }
    expect(scan(unknown, shown)).toEqual([]);
  });

  it("removes the addresses of people, and keeps those of the stack and of Libredi", () => {
    const shown = scrubText(
      unknown,
      "ops@retail.test called https://hooks.retail.test:8443/libredi/T0/abc?x=1 from 203.0.113.9 and 2001:db8::7 at 20:40:03, GLN 9520000000011, tel 33123456789",
    );
    expect(shown).toMatch(
      /^\[email-\w{6}\] called https:\/\/\[host-\w{6}\]:8443\/\[path\] from \[address-\w{6}\] and \[address-\w{6}\] at 20:40:03, GLN \[number\], tel \[number\]$/,
    );
    const kept =
      "http://api:8080 postgres 127.0.0.1 10.2.3.4 ::1 https://github.com/imapanda/libredi/issues/5 ghcr.io/imapanda/libredi-api:1.0.0 sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef 018f3a2b-1c2d-7e3f-8a4b-5c6d7e8f9a0b PostgreSQL 18.3 2027-01-01T20:40:03.123Z scripts/check-stack.sh docs/operations.md#a-queue-that-does-not-drain";
    expect(scrubText(unknown, kept)).toBe(kept);
  });

  it.each([
    [
      "EDIFACT",
      "failed on UNB+UNOA:3+9520000000011:14+9520000000035:14+301015:0830+IC1'UNH+1+ORDERS",
    ],
    ["a segment", "cannot read NAD+BY+9520000000011::9' here"],
    ["X12", "got ISA*00*          *00*"],
    ["XML", "body <?xml version='1.0'?><Invoice><ID>INV-9</ID>"],
  ])("removes a document from where it starts: %s", (_, text) => {
    const shown = scrubText(unknown, text);
    expect(shown).toMatch(/\[document\]$/);
    expect(shown).not.toMatch(/INV-9|ORDERS|NAD\+/);
  });
});

const log = (fields: Record<string, unknown>, service = "worker") =>
  JSON.parse(redactLogLine(known, service, JSON.stringify(fields))) as Record<string, unknown>;

describe("a line of a log", () => {
  it("keeps what says what happened, when and to which message", () => {
    const line = {
      time: "2027-01-01T20:40:03.123Z",
      level: "error",
      msg: "job failed",
      service: "worker",
      traceId: hex(32),
      messageId: "018f3a2b-1c2d-7e3f-8a4b-5c6d7e8f9a0b",
      queue: "messages",
      errorName: "MappingError",
      errorCode: "TIMEOUT",
      attempt: 3,
      durationMs: 14,
      partnerId: "12",
      environment: "production",
    };
    expect(log(line)).toEqual(line);
  });

  it("replaces names, and removes every field it does not know", () => {
    expect(
      log({
        msg: `endpoint retail-sftp refused for ${PASSWORD}`,
        endpoint: "retail-sftp",
        name: "someone else",
        remoteName: "ORDERS_0100.edi",
        fileName: "x.edi",
        error: "GLN 9520000000011 is not a number",
        password: "anything",
        nested: { found: "12.50 EUR", code: "BAD_PRICE", list: ["a", 1, true] },
        gln: 9520000000011,
      }),
    ).toEqual({
      msg: "endpoint [endpoint-1] refused for [secret]",
      endpoint: "[endpoint-1]",
      name: expect.stringMatching(/^\[name-\w{6}\]$/),
      remoteName: "[removed]",
      fileName: "[removed]",
      error: "[removed]",
      password: "[removed]",
      nested: { found: "[removed]", code: "BAD_PRICE", list: ["[removed]", 1, true] },
      gln: "[number]",
    });
  });

  it("keeps the route of a request, without its query and the values in it", () => {
    expect(
      log({ req: { method: "GET", url: "/messages?fileName=po-0100.edi&partnerId=5" } }),
    ).toEqual({
      req: { method: "GET", url: "/messages?[query]" },
    });
    expect(requestPath(known, "/api/environments/test/partners/12/Retail%20SA")).toMatch(
      /^\/api\/environments\/test\/partners\/12\/\[part-\w{6}\]$/,
    );
    expect(requestPath(known, "/x/retail")).toBe("/x/[sftp-user-1]");
  });

  it("takes nothing on trust from the other programs of the stack", () => {
    const sftp = log(
      {
        level: "info",
        time: "2027-01-01T20:40:03.123",
        sender: "sftpd",
        username: "retail",
        ip: "203.0.113.9",
        message:
          'User "retail" logged in, home dir: "/srv/sftpgo/data/retail", from 203.0.113.9, file /in/po-0100.edi',
      },
      "sftp-gateway",
    );
    expect(sftp).toMatchObject({ sender: "sftpd", username: "[sftp-user-1]", ip: "[removed]" });
    expect(sftp["message"]).toMatch(
      /^User "\[sftp-user-1\]" logged in, home dir: "\[removed\]", from \[address-\w{6}\], file \[path\]$/,
    );

    const pg = (line: string) => redactLogLine(known, "postgres", line);
    expect(
      pg(
        '2027-01-01 20:40:03.123 UTC [77] ERROR:  duplicate key value violates unique constraint "messages_pkey"',
      ),
    ).toBe(
      '2027-01-01 20:40:03.123 UTC [77] ERROR: duplicate key value violates unique constraint "messages_pkey"',
    );
    expect(
      pg(
        '2027-01-01 20:40:03.123 UTC [77] ERROR:  invalid input syntax for type bigint: "Retail 12"',
      ),
    ).toBe(
      '2027-01-01 20:40:03.123 UTC [77] ERROR: invalid input syntax for type bigint: "[removed]"',
    );
    for (const what of [
      "DETAIL:  Key (name)=(Acme) already exists.",
      "STATEMENT:  INSERT INTO api.partners VALUES ('Acme')",
    ]) {
      expect(pg(`2027-01-01 20:40:03.123 UTC [77] ${what}`)).toMatch(
        /^2027.* (DETAIL|STATEMENT): \[removed\]$/,
      );
    }
    expect(pg("\tVALUES ('Acme')")).toBe("[a line of 16 characters, removed]");
  });

  it("keeps what the migration says it did, without the values an error quotes", () => {
    const migrate = (line: string) => redactLogLine(known, "migrate", line);
    for (const line of [
      "applied 34 sender_partners (12 ms)",
      "nothing to apply",
      "login role libredi_api_login ready",
    ]) {
      expect(migrate(line)).toBe(line);
    }
    expect(
      migrate(
        'libredi-migrate: migration 35 (x) failed: invalid value "Zanzibar 12" for column "partner_id"',
      ),
    ).toBe(
      'libredi-migrate: migration 35 (x) failed: invalid value "[removed]" for column "partner_id"',
    );
  });

  it("keeps where a crash happened, and not what it says", () => {
    const crash = [
      "RangeError: price 12.50 of 9520000000011",
      "    at parse (file:///app/dist/main.js:120:7)",
      "    at async run (node:internal/main:4:1)",
      "  found: 'UNB+UNOA:3'",
    ];
    expect(crash.map((line) => redactLogLine(known, "api", line))).toEqual([
      "RangeError: [removed]",
      "    at parse (file:///app/dist/main.js:120:7)",
      "    at run (node:internal/main:4:1)",
      "[a line of 21 characters that is not JSON, removed]",
    ]);
    expect(redactLogLine(known, "api", '{"msg":"cut')).toMatch(/^\[a line of 11 characters/);
  });

  it("lets nothing of a value through, whatever the field and the service", () => {
    const planted = "Zanzibar-Supplies_42";
    fc.assert(
      fc.property(
        fc.constantFrom("api", "worker", "sftp-gateway", "proxy", "postgres"),
        fc.string({
          minLength: 1,
          maxLength: 12,
          unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABC_"),
        }),
        (service, key) => {
          fc.pre(!["msg", "message", "level", "time", "ts", "service"].includes(key));
          // A word field keeps words: what is planted there is not one of a document (spaces, accents).
          const shown = redactLogLine(
            known,
            service,
            JSON.stringify({ [key]: `${planted} é "quoted"` }),
          );
          expect(shown).not.toContain(planted);
        },
      ),
    );
  });
});

describe("the configuration", () => {
  it("shows a setting of .env when it is a choice, and only that it is set otherwise", () => {
    expect(
      redactEnv(
        known,
        `# a comment with ${PASSWORD}\nPOSTGRES_PASSWORD=${PASSWORD}\nLIBREDI_VERSION=1.0.0\nLIBREDI_PORT="8080"\nLIBREDI_DOMAIN=edi.retail.test\nEMPTY=\nCOMPOSE_PROFILES=sftp,tls\nMY_OWN=thing\nLIBREDI_SFTP_PORT=${SHORT}\n`,
      ),
    ).toBe(
      "POSTGRES_PASSWORD=[set]\nLIBREDI_VERSION=1.0.0\nLIBREDI_PORT=8080\nLIBREDI_DOMAIN=[set]\nEMPTY=\nCOMPOSE_PROFILES=sftp,tls\nMY_OWN=[set]\nLIBREDI_SFTP_PORT=[set]\n",
    );
  });

  it("shows the structure of connectors.json, without where it connects and as whom", () => {
    const connectors = {
      database: { env: "LIBREDI_DATABASE_URL" },
      archiveDir: "/var/lib/libredi/archive",
      intake: {
        url: "http://api:8080",
        token: { file: "/etc/libredi/secrets/intake-token" },
        environment: "test",
      },
      sftpGateway: {
        username: "sftpgo",
        partners: { retail: "1" },
        endpoints: { retail: "retail-sftp" },
        environments: { retail: "production" },
      },
      endpoints: [
        {
          name: "retail-sftp",
          kind: "sftp",
          partner: "1",
          poll: { interval: "1m", dir: "/out/retail" },
          sftp: {
            host: "sftp.retail.test",
            port: 22,
            user: "libredi",
            password: { stored: "password" },
            hostKeyFingerprint: "SHA256:abc (ED25519)",
          },
        },
        {
          name: "hook",
          kind: "webhook",
          webhook: {
            url: "https://hooks.retail.test/T0/secret-path",
            secret: { env: "HOOK" },
            surprise: "Acme",
          },
        },
      ],
    };
    const shown = redactJson(known, JSON.stringify(connectors));
    expect(JSON.parse(shown)).toMatchObject({
      database: { env: "LIBREDI_DATABASE_URL" },
      intake: { url: "[removed]", environment: "test", token: { file: "[removed]" } },
      sftpGateway: {
        partners: { "[sftp-user-1]": expect.stringMatching(/^\[partner-/) },
        endpoints: { "[sftp-user-1]": "[endpoint-1]" },
        environments: { "[sftp-user-1]": "production" },
      },
      endpoints: [
        {
          name: "[endpoint-1]",
          kind: "sftp",
          poll: { interval: "1m", dir: "[removed]" },
          sftp: { host: "[host-1]", port: 22, password: { stored: "[removed]" } },
        },
        { kind: "webhook", webhook: { url: "[removed]", secret: { env: "HOOK" } } },
      ],
    });
    expect(shown).not.toMatch(/retail|Acme|surprise|T0|SHA256/i);
    expect(redactJson(known, "{ not json")).toBe("[not valid JSON: 10 characters, not included]\n");
    expect(namesOfConnectors(JSON.stringify(connectors))).toEqual(
      expect.arrayContaining([
        { kind: "sftp-user", value: "retail" },
        { kind: "endpoint", value: "hook" },
        { kind: "host", value: "hooks.retail.test" },
        { kind: "folder", value: "/out/retail" },
      ]),
    );
    expect(namesOfConnectors("{ not json")).toEqual([]);
  });

  it("takes the path of a webhook for the secret it often is, and none of the stack's own addresses", () => {
    expect(secretsOfUrl("https://hooks.retail.test/T024/B99/hook-path-of-retail?sig=abc")).toEqual([
      "T024/B99/hook-path-of-retail?sig=abc",
      "hook-path-of-retail",
    ]);
    for (const url of [
      "http://api:8080/messages",
      "http://sftp-gateway:8080",
      "https://hooks.retail.test/",
      "not an address",
    ]) {
      expect(secretsOfUrl(url)).toEqual([]);
    }
  });

  it("keeps the durations of retention.json and the environments of alerts.json", () => {
    const retention = {
      schemaVersion: 1,
      environments: { production: { default: "P6Y", documents: { invoice: "P10Y" } } },
    };
    expect(JSON.parse(redactJson(known, JSON.stringify(retention)))).toEqual(retention);
    const alerts = {
      consoleUrl: "https://edi.retail.test",
      environments: {
        test: {
          failed: true,
          channels: [{ type: "email", to: ["a@retail.test"], endpoint: "retail-sftp" }],
        },
      },
    };
    expect(JSON.parse(redactJson(known, JSON.stringify(alerts)))).toEqual({
      consoleUrl: "[removed]",
      environments: {
        test: {
          failed: true,
          channels: [{ type: "email", to: ["[removed]"], endpoint: "[endpoint-1]" }],
        },
      },
    });
  });

  it("keeps the keys of an override, and its numbers, sizes and switches", () => {
    const yaml = [
      `# ${PASSWORD}`,
      "services:",
      "  worker:",
      "    mem_limit: 1g",
      "    read_only: true",
      "    environment:",
      `      SOME_SECRET: ${PASSWORD}`,
      "      LOG_LEVEL: debug",
      "      NOTE: |",
      "        two lines that name",
      "        Sample Retail",
      "    volumes:",
      "      - /srv/retail:/srv/erp",
      "      - type: bind",
      "        source: /srv/retail",
      "",
    ].join("\n");
    expect(redactYaml(known, yaml)).toBe(
      [
        "services:",
        "  worker:",
        "    mem_limit: 1g",
        "    read_only: true",
        "    environment:",
        "      SOME_SECRET: [removed]",
        "      LOG_LEVEL: [removed]",
        "      NOTE: [removed]",
        "    volumes:",
        "      - [removed]",
        "      - type: [removed]",
        "        source: [removed]",
        "",
      ].join("\n"),
    );
  });
});

describe("the last check", () => {
  it("finds what should not be there, says where, and never what", () => {
    const text = [
      "fine",
      `a ${PASSWORD}`,
      "Sample Retail",
      `x ${API_TOKEN}`,
      "ops@retail.test",
      "UNB+UNOA:3+1+2'",
    ].join("\n");
    const left = scan(known, text);
    expect(new Set(left.map(({ line }) => line))).toEqual(new Set([2, 3, 4, 5, 6]));
    expect(JSON.stringify(left)).not.toContain(PASSWORD);
    expect(scan(unknown, `key ${PASSWORD}`)).toEqual([
      { line: 1, what: "a run of characters like a key" },
    ]);
    expect(
      scan(known, '{"traceId":"0123456789abcdef0123456789abcdef","spanId":"0123456789abcdef"}'),
    ).toEqual([]);
  });

  it("tells a key from a name, a path, a digest or an id", () => {
    expect(
      opaqueRuns(
        "packages/service-kit/src/check-go-live.script.test.ts LIBREDI_API_REQUESTS_PER_MINUTE 018f3a2b-1c2d-7e3f-8a4b-5c6d7e8f9a0b libredi_connectors_login",
      ),
    ).toEqual([]);
    expect(opaqueRuns(hex(32))).toHaveLength(1);
    expect(
      opaqueRuns(Buffer.from("thirty-two bytes of a master key").toString("base64")),
    ).toHaveLength(1);
  });

  it("passes what the rules give, for any line they are given", () => {
    const pieces = [
      PASSWORD,
      API_TOKEN,
      AGE,
      "ops@retail.test",
      "Sample Retail",
      "UNH+1+ORDERS'",
      "https://a:b@c.test/d",
      "password=hunter22",
      "ok",
      "the queue",
    ];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...pieces), { maxLength: 6 }),
        fc.constantFrom("msg", "endpoint", "error", "code", "url"),
        (parts, key) => {
          const text = parts.join(" ");
          expect(scan(known, scrubText(known, text))).toEqual([]);
          for (const service of ["api", "sftp-gateway"]) {
            expect(
              scan(known, redactLogLine(known, service, JSON.stringify({ [key]: text }))),
            ).toEqual([]);
          }
        },
      ),
    );
  });
});
