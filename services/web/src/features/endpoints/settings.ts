import type { Components } from "@libredi/contracts/api";

/*
 * The settings of an endpoint, between the api's JSON and the rows of the form (#587). The
 * connectors decode them into typed fields (contracts/openapi/connectors.yaml, EndpointTest): a
 * port is a number, and a password is the reference of a secret. So each row has a type, and the
 * settings read from the api come back the same when nothing was changed, but for a known text: it
 * is trimmed, and not set when it is blank, which is what the connectors make of an empty one.
 */

export type EndpointKind = Components["schemas"]["EndpointKind"];
export type Settings = Components["schemas"]["Endpoint"]["settings"];

/** Where the connectors find a secret: exactly one of them, in the reference of the api. */
export const SECRET_SOURCES = ["stored", "env", "file"] as const;
export type SecretSource = (typeof SECRET_SOURCES)[number];

/** What a setting of any name may be. */
export const ROW_TYPES = ["text", "number", "boolean", "secret", "json"] as const;
export type RowType = (typeof ROW_TYPES)[number];

/** A setting as it is typed: a value is text until it is saved. */
export interface Row {
  readonly name: string;
  readonly type: RowType;
  /** The value, or the name of the secret. */
  readonly value: string;
  /** Of a secret only. */
  readonly source: SecretSource;
}

/** The field of a sealed secret, as the api takes it: a letter, then letters, digits and dashes. */
export const SECRET_FIELD = "[a-z][a-zA-Z0-9\\-]{0,31}";

type TlsMode = "explicit" | "implicit" | "starttls" | "none";

/** A setting a kind of endpoint is known to take, which the form shows with its own label. */
export type KnownSetting =
  | {
      readonly name:
        | "host"
        | "user"
        | "hostKeyFingerprint"
        | "knownHostsFile"
        | "dir"
        | "caFile"
        | "url"
        | "mailbox";
      readonly type: "text";
    }
  | { readonly name: "port" | "maxFileBytes"; readonly type: "number" }
  | { readonly name: "password" | "privateKey" | "secret"; readonly type: "secret" }
  | {
      readonly name: "tls";
      readonly type: "choice";
      /** The first one is what an absent setting means. */
      readonly choices: readonly [TlsMode, ...TlsMode[]];
    };

const HOST: KnownSetting = { name: "host", type: "text" };
const PORT: KnownSetting = { name: "port", type: "number" };
const USER: KnownSetting = { name: "user", type: "text" };
const PASSWORD: KnownSetting = { name: "password", type: "secret" };
const DIR: KnownSetting = { name: "dir", type: "text" };
const CA_FILE: KnownSetting = { name: "caFile", type: "text" };
/** Read by the api, for every kind: the size a file received through the endpoint may have. */
const MAX_FILE_BYTES: KnownSetting = { name: "maxFileBytes", type: "number" };

/** What each kind takes, as the contract of the connectors lists it. */
export const KNOWN_SETTINGS: Readonly<Record<EndpointKind, readonly KnownSetting[]>> = {
  "sftp-folder": [MAX_FILE_BYTES],
  "sftp-remote": [
    HOST,
    PORT,
    USER,
    PASSWORD,
    { name: "privateKey", type: "secret" },
    { name: "hostKeyFingerprint", type: "text" },
    { name: "knownHostsFile", type: "text" },
    DIR,
    MAX_FILE_BYTES,
  ],
  "ftp-remote": [
    HOST,
    PORT,
    USER,
    PASSWORD,
    { name: "tls", type: "choice", choices: ["explicit", "implicit", "none"] },
    CA_FILE,
    DIR,
    MAX_FILE_BYTES,
  ],
  as2: [MAX_FILE_BYTES],
  "http-webhook": [
    { name: "url", type: "text" },
    { name: "secret", type: "secret" },
  ],
  mailbox: [
    HOST,
    PORT,
    USER,
    PASSWORD,
    { name: "tls", type: "choice", choices: ["implicit", "starttls", "none"] },
    CA_FILE,
    { name: "mailbox", type: "text" },
    MAX_FILE_BYTES,
  ],
  "local-folder": [DIR, MAX_FILE_BYTES],
};

/** What the connectors need to test a kind: one setting of each group. */
const NEEDED: Readonly<Partial<Record<EndpointKind, readonly (readonly string[])[]>>> = {
  "sftp-remote": [
    ["host"],
    ["user"],
    ["password", "privateKey"],
    ["hostKeyFingerprint", "knownHostsFile"],
  ],
  "ftp-remote": [["host"], ["user"], ["password"]],
  mailbox: [["host"], ["user"], ["password"]],
  "local-folder": [["dir"]],
  "http-webhook": [["url"]],
};

/** The groups of settings a connection test still needs, each with its alternatives. */
export function missingForTest(
  kind: EndpointKind,
  settings: Settings,
): readonly (readonly string[])[] {
  return (NEEDED[kind] ?? []).filter(
    (group) => !group.some((name) => Object.hasOwn(settings, name)),
  );
}

// What follows is the api's rule (`checkSettings` of services/api/src/configuration/service.ts),
// checked here too so that a pasted password is refused before it leaves the browser. Both run
// packages/contracts/src/secret-setting-cases.json. The api stays the one that decides.
const SECRET_WORDS = new Set(
  "password passwords passwd pwd pass passphrase secret secrets token tokens credential credentials authorization key apikey apikeys privatekey privatekeys secretkeys accesskeys bearer hmac pw auth".split(
    " ",
  ),
);
/** What may follow the name of a secret and says how it is written: `privateKeyPem`. */
const WRITTEN_AS = new Set(["pem", "base64", "hex", "value", "text"]);
const PUBLIC_KEYS = new Set(["publickey", "hostkey"]);
/** What `auth: { ... }` may say in clear: who logs in, and how. */
const LOGIN = new Set(["type", "scheme", "method", "mechanism", "user", "username", "realm"]);

const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/**
 * Whether the name of a setting is that of a secret, whose value is refused: its last word decides,
 * so `tokenUrl` and `passwordFile` are not secrets.
 */
export function namesASecret(name: string): boolean {
  const all = words(name);
  while (all.length > 1 && WRITTEN_AS.has(all.at(-1) ?? "")) all.pop();
  // `apiKeys` is two words, and `keys` alone says nothing: `hostKeys` are public.
  const two = all.slice(-2).join("");
  return (SECRET_WORDS.has(all.at(-1) ?? "") || SECRET_WORDS.has(two)) && !PUBLIC_KEYS.has(two);
}

/** Whether a text is an address with a password in it, or a web address with a user. */
function holdsCredentials(text: string): boolean {
  if (!/^\s*[a-z][a-z0-9+.-]*:/i.test(text) || !URL.canParse(text)) return false;
  const url = new URL(text);
  return url.password !== "" || (/^https?:$/.test(url.protocol) && url.username !== "");
}

/** Whether the page hides the value of a setting of this name, in case a secret was pasted in it. */
export function looksSecret(name: string): boolean {
  return /pass|secret|token|private|credential|apikey|api_key/i.test(name);
}

/** A reference to a secret: exactly one of stored, env or file, with a name. */
export function secretReference(
  value: unknown,
): { readonly source: SecretSource; readonly name: string } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  const [key, name] = entries[0] ?? [];
  const source = SECRET_SOURCES.find((candidate) => candidate === key);
  if (entries.length !== 1 || source === undefined) return undefined;
  return typeof name === "string" && name !== "" ? { source, name } : undefined;
}

/** The names of the stored secrets the settings refer to, at any depth. */
export function storedSecrets(settings: unknown): string[] {
  if (Array.isArray(settings)) return settings.flatMap(storedSecrets);
  const reference = secretReference(settings);
  if (reference !== undefined) return reference.source === "stored" ? [reference.name] : [];
  if (typeof settings !== "object" || settings === null) return [];
  return Object.values(settings).flatMap(storedSecrets);
}

/** Whether a value is given in clear where a secret has to be named. */
const inClear = (value: unknown): boolean =>
  value !== null && typeof value !== "boolean" && secretReference(value) === undefined;

/** Whether a setting opens the settings of a login, `auth: { ... }`. */
const opensALogin = (name: string, value: unknown): value is Readonly<Record<string, unknown>> =>
  words(name).at(-1) === "auth" &&
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  secretReference(value) === undefined;

/** Whether the part `name` of a value, or of a login, holds the value of a secret. */
const holdsSecret = (name: string, value: unknown, login = false): boolean =>
  inClear(value) &&
  (login ? !LOGIN.has(name.toLowerCase()) : namesASecret(name) && !opensALogin(name, value));

interface Held {
  readonly name: string;
  readonly reason: "secret" | "address";
}
/** The settings that hold the value of a secret, at any depth, and the addresses that do. */
export function heldSecrets(value: unknown, at = "", login = false): Held[] {
  if (Array.isArray(value)) return value.flatMap((item) => heldSecrets(item, at));
  if (typeof value === "string" && holdsCredentials(value))
    return [{ name: at, reason: "address" }];
  if (typeof value !== "object" || value === null) return [];
  if (secretReference(value) !== undefined) return [];
  return Object.entries(value).flatMap(([name, inner]) =>
    holdsSecret(name, inner, login)
      ? [{ name, reason: "secret" as const }]
      : heldSecrets(inner, name, opensALogin(name, inner)),
  );
}

/** A value with the secrets it holds emptied: the page never has them, and they have to be named. */
function withoutSecrets(value: unknown, login = false): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutSecrets(item));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [
      name,
      holdsSecret(name, inner, login) ? "" : withoutSecrets(inner, opensALogin(name, inner)),
    ]),
  );
}

/** The value of a row where it is only read: a secret by its place, an address without its secret. */
export const shownValue = ({ type, value, source }: Row): string =>
  type === "secret" ? `{"${source}": "${value}"}` : holdsCredentials(value) ? "…" : value;

export const emptyRow = (name = "", type: RowType = "text"): Row => ({
  name,
  type,
  value: "",
  source: "stored",
});

/** The row of a setting of any name; the value of a secret is never put in the page. */
function rowOf(name: string, value: unknown): Row {
  const reference = secretReference(value);
  if (reference !== undefined) {
    return { name, type: "secret", value: reference.name, source: reference.source };
  }
  const row = emptyRow(name);
  if (typeof value === "boolean") return { ...row, type: "boolean", value: String(value) };
  // A secret saved by its value, by a version that took it: a reference has to replace it.
  if (holdsSecret(name, value)) return { ...row, type: "secret" };
  if (typeof value === "string") return { ...row, value };
  if (typeof value === "number") return { ...row, type: "number", value: String(value) };
  return {
    ...row,
    type: "json",
    value: JSON.stringify(withoutSecrets(value, opensALogin(name, value)), null, 2),
  };
}

/** The row of a known setting, or undefined when its value is not what the setting takes. */
function knownRow(known: KnownSetting, value: unknown): Row | undefined {
  const row = rowOf(known.name, value);
  switch (known.type) {
    case "secret":
      return row.type === "secret" ? row : undefined;
    case "number":
      // The form of an earlier version saved "2222": the connectors take the number only.
      return row.type === "number" || (row.type === "text" && /^\d{1,15}$/.test(row.value))
        ? { ...row, type: "number" }
        : undefined;
    case "choice":
      return row.type === "text" && known.choices.some((choice) => choice === row.value)
        ? row
        : undefined;
    case "text":
      return row.type === "text" ? row : undefined;
  }
}

export interface SettingsDraft {
  /** The known settings of the kind, by name; absent when not set. */
  readonly known: Readonly<Record<string, Row>>;
  /** The others, in the order of the settings. */
  readonly others: readonly Row[];
}

/** The rows of the settings of an endpoint. */
export function draftOf(kind: EndpointKind, settings: Settings): SettingsDraft {
  const known: Record<string, Row> = {};
  const others: Row[] = [];
  for (const [name, value] of Object.entries(settings)) {
    const setting = KNOWN_SETTINGS[kind].find((candidate) => candidate.name === name);
    const row = setting === undefined ? undefined : knownRow(setting, value);
    if (row === undefined) others.push(rowOf(name, value));
    else known[name] = row;
  }
  return { known, others };
}

/** Why the rows cannot be saved, with the setting to change. */
export interface SettingsProblem {
  readonly reason: "secret" | "address" | "secretName" | "number" | "json" | "twice" | "noName";
  readonly name: string;
  /** The row to change: the name of a known setting, or the place of another one. */
  readonly row: string | number;
}

function readRow(row: Row): { readonly value: unknown } | SettingsProblem["reason"] {
  switch (row.type) {
    case "number": {
      const value = Number(row.value);
      return row.value.trim() === "" || !Number.isFinite(value) ? "number" : { value };
    }
    case "boolean":
      return { value: row.value === "true" };
    case "secret":
      return row.value.trim() === "" ? "secretName" : { value: { [row.source]: row.value.trim() } };
    case "json":
      try {
        return { value: JSON.parse(row.value) as unknown };
      } catch {
        return "json";
      }
    default:
      return { value: row.value };
  }
}

/** The settings to save, or the first problem. A row added with neither name nor value is ignored. */
export function settingsOf(
  kind: EndpointKind,
  draft: SettingsDraft,
): { readonly settings: Settings } | { readonly problem: SettingsProblem } {
  const rows: { readonly at: string | number; readonly row: Row }[] = [
    ...KNOWN_SETTINGS[kind].flatMap((setting) => {
      const { name } = setting;
      const row = draft.known[name];
      // Chosen for another kind, which has other choices: the form shows it as not set.
      if (setting.type === "choice" && !setting.choices.some((choice) => choice === row?.value)) {
        return [];
      }
      // A secret whose place is chosen needs its name; any other setting left empty is not set.
      return row === undefined || (row.type !== "secret" && row.value.trim() === "")
        ? []
        : [{ at: name, row: row.type === "text" ? { ...row, value: row.value.trim() } : row }];
    }),
    ...draft.others
      .map((row, at) => ({ at, row: { ...row, name: row.name.trim() } }))
      .filter(({ row }) => row.name !== "" || row.value.trim() !== ""),
  ];
  const entries: [string, unknown][] = [];
  for (const { at, row } of rows) {
    const { name } = row;
    const problem = (reason: SettingsProblem["reason"], of = name) => ({
      problem: { reason, name: of, row: at },
    });
    if (name === "") return problem("noName");
    if (entries.some(([other]) => other === name)) return problem("twice");
    const read = readRow(row);
    if (typeof read === "string") return problem(read);
    const [held] = heldSecrets({ [name]: read.value });
    if (held !== undefined) return problem(held.reason, held.name);
    entries.push([name, read.value]);
  }
  return { settings: Object.fromEntries(entries) as Settings };
}
