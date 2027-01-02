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

  it("finds a secret stuck to other characters, and a name however a file or a host writes it", () => {
    const some = new Known(
      ["hunter22x", "abc1"].flatMap(secretsOf),
      [
        { kind: "partner", value: "Acme Corp" },
        { kind: "partner", value: "Björk Müller" },
      ],
      SALT,
    );
    expect(some.replace("login xhunter22xy failed")).toBe("login x[secret]y failed");
    // Too short to be told from a part of a word.
    expect(some.replace("abc1 abc12")).toBe("[secret] abc12");
    for (const form of ["Acme Corp", "ACME-CORP", "acme_corp", "acmecorp", "Acme%20Corp"]) {
      expect(some.replace(`${form}.edi`)).toMatch(/^\[partner-[12]\]\.edi$/);
    }
    for (const form of ["NFC", "NFD"]) {
      expect(some.has("Björk Müller".normalize(form))).toBe(true);
    }
    expect(some.has("BJORK MULLER")).toBe(true);
  });

  it("does not take a word of every bundle, or a count, for a name", () => {
    const common = new Known(
      [],
      ["folder", "libredi", "Production", "200", "in"].map((value) => ({ kind: "partner", value })),
      SALT,
    );
    const text = "libredi production folder in 200 ms";
    expect(common.replace(text)).toBe(text);
    expect(common.pseudonyms).toEqual([]);
  });

  it("numbers the names in an order that says nothing of the alphabet", () => {
    const values = Array.from({ length: 30 }, (_, i) => `partner ${String(i).padStart(2, "0")}x`);
    const order = (salt: string) =>
      new Known(
        [],
        values.map((value) => ({ kind: "partner" as const, value })),
        salt,
      ).pseudonyms.map(({ value }) => value);
    expect(order(SALT)).not.toEqual(values);
    expect(order(SALT)).not.toEqual(order("another salt, of another bundle"));
    expect(order(SALT)).toEqual(order(SALT));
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
    ["a key in lower case", "k3j4h5g6f7d8s9a0q1w2e3r4t5y6u7"],
    ["another word for a password", "pwd=hunter22 and pass: hunter22"],
    ["a sentence", "the password is hunter22"],
    ["a name with an end", "aws_secret_access_key=abcd1234"],
    ["a header of another scheme", "Authorization: Token abcd1234"],
    ["a cookie", "Cookie: session=abcd1234; other=hunter22"],
    ["a user and its password", "login retail:hunter22@files failed"],
    ["a cloud key", `AKIA${"IOSFODNN7ABCDEFG"}`],
    ["a token of a forge", `ghp_${"a1B2".repeat(9)}`],
    ["a token of a chat", `xoxb-${"1234-abcd1234"}`],
  ])("removes %s", (_, text) => {
    const shown = scrubText(unknown, text);
    expect(shown).toMatch(/\[secret\]|\[opaque\]|\[user\]@/);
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
    // Without a scheme, and the path of a webhook with it.
    expect(scrubText(unknown, "posted to hooks.retail.test/services/T0/B0/XXXX")).toMatch(
      /^posted to \[host-\w{6}\]\/\[path\]$/,
    );
    expect(scrubText(unknown, "requireAuthentication: none, tls: starttls")).toBe(
      "requireAuthentication: none, tls: starttls",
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
    ["a line of an XML file", "INV-9</cbc:ID>"],
    ["an X12 segment", "at ST*850*0001~INV-9"],
  ])("removes a document from where it starts: %s", (_, text) => {
    const shown = scrubText(unknown, text);
    expect(shown).toMatch(/\[document\]$/);
    expect(shown).not.toMatch(/INV-9|ORDERS|NAD\+/);
  });
});

// Anyone who sends a request can have a long line logged: each rule ends in a moment, whatever it is.
it.each([
  ["a-", 8_190],
  ["1", 16_380],
  ["a.", 8_190],
  ["a_", 8_190],
  ["AAA+", 4_090],
  ["a:", 8_190],
  ["'", 16_380],
  [" ", 16_380],
  ["token=", 2_700],
  ["1:", 8_190],
  ["a@", 8_190],
  ["<a", 8_190],
])("reads the longest line of %j in a moment", (piece, times) => {
  const text = piece.repeat(times);
  const started = performance.now();
  scan(unknown, scrubText(unknown, `${text}@`));
  scan(unknown, text);
  redactLogLine(unknown, "sftp-gateway", JSON.stringify({ message: text.slice(0, 16_000) }));
  redactLogLine(unknown, "postgres", `2027-01-01 20:40:03 UTC [7] ERROR:  relation ${text}`);
  redactYaml(unknown, `a: ${text}\n${text}`);
  redactEnv(unknown, `A=${text}\n${text}=1`);
  // Milliseconds: a hundred times more is the time of a busy machine, and seconds are a mistake.
  expect(performance.now() - started).toBeLessThan(2_000);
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

  it("keeps an id only when it is one, and the last check agrees", () => {
    const line = {
      // A proxy in front gives 32 random digits; a caller can give anything.
      reqId: hex(32),
      jobId: "12",
      tokenId: "0123456789abcdef",
      id: "9520000000011",
      requestId: "someone-at-retail",
      status: 200,
      count: 9520000000011,
      time: 1798838061788,
    };
    const shown = log(line, "api");
    expect(shown).toEqual({
      reqId: expect.stringMatching(/^\[id-\w{6}\]$/),
      jobId: "12",
      tokenId: "0123456789abcdef",
      id: "[identifier-1]",
      requestId: expect.stringMatching(/^\[id-\w{6}\]$/),
      status: 200,
      count: "[number]",
      time: 1798838061788,
    });
    expect(scan(known, JSON.stringify(shown))).toEqual([]);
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
    expect(requestPath(known, "/messages/retail")).toBe("/messages/[sftp-user-1]");
  });

  it("takes an address with a password whole, in the sentence of any program", () => {
    for (const [sent, shown] of [
      [
        "login failed for https://bob:pw9999@sftp-partner/in/orders.edi",
        /^login failed for https:\/\/\[user\]@\[host-\w{6}\]\/\[path\]$/,
      ],
      [
        "cannot open //bob:pw9999@sftp-partner/in/a b.edi: refused",
        /^cannot open \[path\]: refused$/,
      ],
      ['dial "sftp://bob:p\'w)9@10.0.0.7:22/in"', /^dial "\[removed\]"$/],
      [
        "GET https://bob:pw9999@partner.test/x",
        /^GET https:\/\/\[user\]@\[host-\w{6}\]\/\[path\]$/,
      ],
    ] as const) {
      for (const service of ["sftp-gateway", "proxy"]) {
        for (const key of ["msg", "message"]) {
          const said = log({ [key]: sent }, service)[key];
          expect(said).toMatch(shown);
          expect(scan(unknown, JSON.stringify({ [key]: said }))).toEqual([]);
        }
      }
      // What the rules would have missed, the last look refuses.
      expect(scan(unknown, sent).length, sent).toBeGreaterThan(0);
    }
    expect(scan(unknown, "for https:[path]//bob:pw9999@sftp-partner")).toHaveLength(1);
  });

  it("removes what shows nothing, behind which a name could hide", () => {
    const hidden = "S\u200bample\u202e Re\u00adtail\u0007 at\ttwo\ufeff";
    expect(scrubText(known, hidden)).toBe("[partner-1] at\ttwo");
    const shown = log({ msg: hidden, name: "Sample \u2066Retail" }, "api");
    expect(shown).toMatchObject({ msg: "[partner-1] at\ttwo" });
    expect(JSON.stringify(shown)).not.toMatch(/Retail|\u2066/);
  });

  it("gives a pseudonym to an id as long as an account number, the same wherever it is", () => {
    const first = log({
      messageId: "123456789",
      reqId: 33123456,
      req: { url: "/messages/123456789" },
    });
    expect(first["messageId"]).toMatch(/^\[id-\w{6}\]$/);
    expect(first["req"]).toEqual({ url: `/messages/${first["messageId"]}` });
    expect(first["reqId"]).toMatch(/^\[id-\w{6}\]$/);
    expect(scan(unknown, JSON.stringify(first))).toEqual([]);
    expect(log({ messageId: "1234567", req: { url: "/messages/1234567" } })).toEqual({
      messageId: "1234567",
      req: { url: "/messages/1234567" },
    });
  });

  it("removes the VAT numbers and accounts of companies that nothing here knows", () => {
    for (const number of [
      "FR40303265045",
      "FR7630006000011234567890189",
      "FR76 3000 6000 0112 3456 7890 189",
      "BE0123456749",
      "ATU12345678",
      "NL123456789B01",
    ]) {
      const line = `the seller ${number} is not known (${number})`;
      expect(scrubText(unknown, line)).toBe("the seller [number] is not known ([number])");
      expect(scan(unknown, line)).toEqual([{ line: 1, what: "a number as long as an identifier" }]);
    }
    // Words, codes and versions stay.
    for (const text of [
      "SQLSTATE 42P01 in LC_ALL=C",
      "UTF8 ISO8859 D96A ORDERS05",
      "HTTP2 TLS13",
    ]) {
      expect(scrubText(unknown, text)).toBe(text);
      expect(scan(unknown, text)).toEqual([]);
    }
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

    // A partner names its files as it likes: nothing says where a name with spaces ends.
    const said = (message: string) => log({ message }, "sftp-gateway")["message"];
    expect(
      said("error renaming /srv/a/in/ORDERS Dupont 4711.edi -> /srv/x y.edi: permission denied"),
    ).toBe("error renaming [path]: permission denied");
    expect(said("removed /in/ORDERS Dupont: 4711 and more")).toBe("removed [path]: 4711 and more");
    expect(said("upload of /in/facture Dupont SA.xml done")).toBe("upload of [path]");
    expect(said("uploaded ORDERS_Dupont_4711.edi, then Dupont.2027.XML: refused")).toBe(
      "uploaded [path], then [path]: refused",
    );
    expect(said("reading Caddyfile.tls of caddy v2.11.1")).toBe(
      "reading Caddyfile.tls of caddy v2.11.1",
    );

    // Only PostgreSQL names our schema: a word with an underscore is a user's anywhere else.
    expect(said('User "retail_shop" logged in')).toBe('User "[removed]" logged in');
    const pg = (line: string) => redactLogLine(known, "postgres", line);
    for (const [sentence, shown] of [
      [
        'password authentication failed for user "dupont_sa"',
        'password authentication failed for user "[removed]"',
      ],
      [
        'password authentication failed for user "libredi_api_login"',
        'password authentication failed for user "libredi_api_login"',
      ],
      ['role "dupont_sa" does not exist', 'role "[removed]" does not exist'],
      [
        'invalid input syntax for type bigint: "dupont_sa"',
        "invalid input syntax for type bigint: [removed]",
      ],
      ['relation "api.messages_old" does not exist', 'relation "[removed]" does not exist'],
      ['relation "old_messages" does not exist', 'relation "old_messages" does not exist'],
    ] as const) {
      expect(pg(`2027-01-01 20:40:03.123 UTC [77] FATAL:  ${sentence}`)).toBe(
        `2027-01-01 20:40:03.123 UTC [77] FATAL: ${shown}`,
      );
    }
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
      "2027-01-01 20:40:03.123 UTC [77] ERROR: invalid input syntax for type bigint: [removed]",
    );
    for (const what of [
      "DETAIL:  Key (name)=(Acme) already exists.",
      "STATEMENT:  INSERT INTO api.partners VALUES ('Acme')",
    ]) {
      expect(pg(`2027-01-01 20:40:03.123 UTC [77] ${what}`)).toMatch(
        /^2027.* (DETAIL|STATEMENT): \[removed\]$/,
      );
    }
    // Only the sentences of the list: a statement that is logged is not one of them.
    expect(pg("2027-01-01 20:40:03.123 UTC [77] LOG:  statement: SELECT $$hunter22$$")).toBe(
      "2027-01-01 20:40:03.123 UTC [77] LOG: [removed]",
    );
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
        { kind: "webhook", webhook: { url: "[removed]", secret: { env: "[removed]" } } },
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

describe("the configuration, in the details that say where and who", () => {
  it("says whether a port is open to others, and not on which address", () => {
    expect(
      redactEnv(
        known,
        "LIBREDI_SFTP_BIND=203.0.113.5\nLIBREDI_TLS_BIND=0.0.0.0\nCOMPOSE_FILE=/home/alice/compose.yaml:compose.images.yaml\nLIBREDI_SFTP_TOKEN=tok",
      ),
    ).toBe(
      "LIBREDI_SFTP_BIND=[an address]\nLIBREDI_TLS_BIND=[every address]\nCOMPOSE_FILE=[file]:compose.images.yaml\nLIBREDI_SFTP_TOKEN=[set]\n",
    );
  });

  it("takes no address, identifier or password for a plain number", () => {
    expect(
      redactYaml(
        known,
        "A: 203.0.113.5\nGLN: 9520000000028\nX_PASSWORD: 4820\ncpus: 0.5\nmem: '512m'\n",
      ),
    ).toBe("A: [removed]\nGLN: [removed]\nX_PASSWORD: [removed]\ncpus: 0.5\nmem: '512m'\n");
    expect(
      JSON.parse(
        redactJson(
          known,
          '{"kind": "acme", "timeout": "a-word", "after": "5m", "port": 22, "x": 95200000000110}',
        ),
      ),
    ).toEqual({
      kind: "[removed]",
      timeout: "[removed]",
      after: "5m",
      port: 22,
      [known.alias("key", "x")]: "[number]",
    });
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
    expect(scan(unknown, "from 203.0.113.9")).toEqual([{ line: 1, what: "a public IP address" }]);
    expect(scan(unknown, "GLN 9520000000011")).toEqual([
      { line: 1, what: "a number as long as an identifier" },
    ]);
    // An endpoint may be called as a key of the configuration is.
    const folder = new Known([], [{ kind: "endpoint", value: "poll" }], SALT);
    expect(scan(folder, '  "poll": {')).toEqual([]);
    expect(scan(folder, '  "name": "poll"')).toHaveLength(1);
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
