import type { Known, Name } from "./known.ts";
import { pseudonym } from "./logs.ts";

/*
 * The configuration: its structure, and the values that say how Libredi behaves. What says where it
 * connects, as whom, with what and for whom is replaced.
 */

/** Settings of `.env` that hold a number or a choice. Every other one only shows that it is set. */
const PLAIN_SETTINGS = new Set([
  ...["COMPOSE_PROFILES", "LIBREDI_VERSION", "LIBREDI_UID", "LIBREDI_GID", "LIBREDI_PORT"],
  ...["LIBREDI_SFTP_PORT", "LIBREDI_SFTP_BAN_SCORE", "LIBREDI_SFTP_BAN_MINUTES"],
  ...["LIBREDI_SFTP_CONNECTIONS_PER_ADDRESS", "LIBREDI_SFTP_CONNECTIONS"],
  ...["LIBREDI_SFTP_PASSWORD_LOGIN", "LIBREDI_HSTS_MAX_AGE", "LIBREDI_RETENTION_APPLY"],
  ...["LIBREDI_POSTGRES_MAX_CONNECTIONS", "LIBREDI_API_DATABASE_CONNECTIONS"],
  ...["LIBREDI_PROXY_RATE_EVENTS", "LIBREDI_PROXY_RATE_WINDOW", "LIBREDI_PROXY_HEADER_TIMEOUT"],
  ...["LIBREDI_PROXY_BODY_TIMEOUT", "LIBREDI_PROXY_WRITE_TIMEOUT", "LIBREDI_PROXY_IDLE_TIMEOUT"],
  ...["LIBREDI_PROXY_API_MAX_BODY", "LIBREDI_API_REQUESTS_PER_MINUTE"],
  ...["LIBREDI_API_REQUESTS_PER_MINUTE_PER_TOKEN", "LIBREDI_API_HEADERS_TIMEOUT_MS"],
  ...["LIBREDI_API_REQUEST_TIMEOUT_MS", "LIBREDI_API_KEEP_ALIVE_TIMEOUT_MS"],
  ...["LIBREDI_API_ROUTE_TIMEOUT_MS", "LIBREDI_PARTNER_MAX_FILE_BYTES"],
  ...["LIBREDI_PARTNER_FILES_PER_MINUTE", "LIBREDI_PARTNER_FILES_PER_DAY"],
  ...["LIBREDI_PARTNER_BYTES_PER_DAY", "LIBREDI_WORKER_CONCURRENCY", "LOG_LEVEL", "METRICS_PORT"],
]);
/** A number, a size, a duration, a version, or a few lower-case words (`sftp,tls`, `debug`). */
const PLAIN_VALUE =
  /^(?:\d{1,12}(?:[a-z]{1,3}|[KMG]i?B)?|\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-z]{1,10}\.?\d{0,4})?|[a-z]{1,20}(?:,[a-z]{1,20}){0,5})$/;
/** Where a port is published: what a helper must know is whether others can reach it. */
const BINDS = new Set(["LIBREDI_SFTP_BIND", "LIBREDI_TLS_BIND"]);

function shownSetting(known: Known, name: string, value: string): string {
  if (value === "") return "";
  if (BINDS.has(name)) {
    if (/^127\.|^\[?::1\]?$|^localhost$/.test(value)) return "[this machine]";
    return /^(?:0\.0\.0\.0|\[?::\]?)$/.test(value) ? "[every address]" : "[an address]";
  }
  if (name === "COMPOSE_FILE") {
    // The names of the files of a release, and no folder.
    const files = value
      .split(":")
      .map((file) => (/^compose(?:\.[a-z]{1,20}){1,2}$/.test(file) ? file : "[file]"));
    return files.join(":");
  }
  return PLAIN_SETTINGS.has(name) && PLAIN_VALUE.test(value) && !known.has(value) ? value : "[set]";
}

/** `.env`: each setting, with its value when it is a choice, and only whether it is set otherwise. */
export function redactEnv(known: Known, text: string): string {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s{0,20}(?:export\s{1,20})?([A-Za-z_][A-Za-z0-9_]{0,100})=(.*)$/.exec(line);
    if (match === null) continue;
    const name = match[1] as string;
    const value = (match[2] as string).trim().replace(/^(["'])(.*)\1$/, "$2");
    lines.push(`${known.has(name) ? "[removed]" : name}=${shownSetting(known, name, value)}`);
  }
  return `${lines.join("\n")}\n`;
}

const DURATION = /^(?:\d{1,6}(?:\.\d{1,3})?(?:ns|us|ms|s|m|h)){1,4}$/;
/** What the settings whose text is one of a few words may say, or how long something takes. */
const WORD_KEYS: Readonly<Record<string, RegExp>> = {
  kind: /^(?:sftp|ftp|folder|imap|smtp|webhook)$/,
  type: /^(?:email|webhook)$/,
  environment: /^(?:test|production)$/,
  tls: /^(?:explicit|implicit|starttls|none)$/,
  requireAuthentication: /^(?:dmarc|dkim|none)$/,
  queue: /^connectors_deliver$/,
  pickup: /^(?:stable|marker)$/,
  body: /^(?:attachment|inline-text)$/,
  env: /^LIBREDI_(?:DATABASE_URL|CONNECTORS_API_TOKEN|SFTPGO_HOOK_PASSWORD)$/,
  hostKeyAlgorithms:
    /^(?:ssh-ed25519|ssh-rsa|rsa-sha2-(?:256|512)|ecdsa-sha2-nistp(?:256|384|521))$/,
  interval: DURATION,
  after: DURATION,
  timeout: DURATION,
  foreignWait: DURATION,
};
/** Every other key of connectors.json, alerts.json and retention.json: words of their contracts. */
export const CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(WORD_KEYS),
  ...["$schema", "schemaVersion", "markerSuffix"],
  ...[
    "database",
    "archiveDir",
    "intake",
    "deliver",
    "certificateCheck",
    "endpoints",
    "sftpGateway",
  ],
  ...["egress", "connectionTest", "allow", "allowedDirs", "allowedEnvPrefixes", "replicaId", "url"],
  ...[
    "token",
    "password",
    "privateKey",
    "secret",
    "apiKey",
    "file",
    "stored",
    "name",
    "id",
    "partner",
  ],
  ...[
    "maxFileBytes",
    "sftp",
    "ftp",
    "folder",
    "imap",
    "smtp",
    "webhook",
    "poll",
    "push",
    "host",
    "port",
  ],
  ...[
    "user",
    "username",
    "hostKeyFingerprint",
    "knownHostsFile",
    "caFile",
    "dir",
    "pattern",
    "moveTo",
  ],
  ...["quarantineDir", "maxFailures", "mailbox", "allowedSenders", "authServId", "errorMailbox"],
  ...["maxMessageSize", "from", "to", "subject", "allowHttp", "doneDir", "errorDir", "concurrency"],
  ...["perEndpoint", "off", "consoleUrl", "partners", "environments", "sweep", "users", "channels"],
  ...[
    "endpoint",
    "failed",
    "stuckAfterMinutes",
    "acknowledgementWithinMinutes",
    "test",
    "production",
  ],
  ...["default", "documents", "order", "orderResponse", "orderChange", "despatchAdvice"],
  ...["receivingAdvice", "invoice"],
]);
const NAME_KEYS: Readonly<Record<string, string>> = {
  name: "endpoint",
  endpoint: "endpoint",
  partner: "partner",
  partners: "partner",
  endpoints: "endpoint",
  user: "user",
  username: "user",
  users: "sftp-user",
  host: "host",
};

function value(known: Known, key: string, v: unknown): unknown {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "number") return Math.abs(v) < 1e10 && !known.has(String(v)) ? v : "[number]";
  if (Array.isArray(v)) {
    // The objects of a list (the endpoints, the channels) have keys of their own.
    return v.map((item) => value(known, typeof item === "object" ? "" : key, item));
  }
  if (typeof v === "object") {
    // The keys of these maps of the SFTP gateway are its users, whatever word they are.
    const users =
      ["partners", "endpoints", "environments"].includes(key) &&
      !isByEnvironment(key, Object.keys(v));
    return Object.fromEntries(
      Object.entries(v).map(([k, inner]) => [
        CONFIG_KEYS.has(k) && !users ? k : pseudonym(known, users ? "sftp-user" : "key", k),
        value(known, users ? key : k, inner),
      ]),
    );
  }
  const text = String(v);
  // How long something is kept (P6Y).
  if (/^P(?:\d{1,4}[YMWD]){1,4}$/.test(text)) return text;
  const words = Object.hasOwn(WORD_KEYS, key) ? WORD_KEYS[key] : undefined;
  if (words !== undefined) return words.test(text) ? text : "[removed]";
  if (key === "environments") return /^(?:test|production)$/.test(text) ? text : "[removed]";
  const kind = Object.hasOwn(NAME_KEYS, key) ? NAME_KEYS[key] : undefined;
  return kind === undefined ? "[removed]" : pseudonym(known, kind, text);
}
/** `environments` of alerts.json and retention.json has the environments as its keys. */
const isByEnvironment = (key: string, keys: readonly string[]) =>
  key === "environments" && keys.every((k) => k === "test" || k === "production");

/** A JSON file of the configuration folder: its structure, without what names or connects. */
export function redactJson(known: Known, text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `[not valid JSON: ${text.length} characters, not included]\n`;
  }
  return `${JSON.stringify(value(known, "", parsed), null, 2)}\n`;
}

/** A switch, a size, a duration or a small number: an address or an identifier is none of them. */
const PLAIN_SCALAR =
  /^(["']?)(?:true|false|null|yes|no|on|off|\{\}|\[\]|\d{1,7}(?:\.\d{1,3})?(?:[kmg]i?b?|ms|s|h)?)\1$/i;
const SECRET_KEY = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH/i;
const YAML_KEY = /^["']?([A-Za-z_][\w.-]{0,100})["']?:(?= |$)/;

/** `compose.override.yaml`: its keys, and the values that are numbers, sizes or switches. */
export function redactYaml(known: Known, text: string): string {
  const lines: string[] = [];
  let folded = -1;
  for (const line of text.split("\n")) {
    const indent = line.search(/\S/);
    if (indent < 0 || line[indent] === "#") continue;
    // The lines of a block of text (`|`, `>`) are a value.
    if (folded >= 0 && indent > folded) continue;
    folded = -1;
    let lead = line.slice(0, indent);
    let rest = line.slice(indent).trim();
    while (rest.startsWith("- ")) {
      lead += "- ";
      rest = rest.slice(2).trimStart();
    }
    const key = YAML_KEY.exec(rest);
    const scalar = (key === null ? rest : rest.slice(key[0].length)).trim();
    if (key !== null && /^[|>][+-]?\d?$/.test(scalar)) folded = indent;
    const plain = PLAIN_SCALAR.test(scalar) && (key === null || !SECRET_KEY.test(key[1] as string));
    const shown = scalar === "" || plain ? scalar : "[removed]";
    const name = key === null ? "" : `${known.has(key[1] as string) ? "[removed]" : key[1]}:`;
    lines.push(`${lead}${name}${name !== "" && shown !== "" ? " " : ""}${shown}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The host of an address, unless it is a service of the stack. */
export function namesOfUrl(address: string): Name[] {
  const host = URL.canParse(address) ? new URL(address).hostname : "";
  return host === "" || /^(?:api|sftp-gateway|localhost)$/.test(host)
    ? []
    : [{ kind: "host", value: host }];
}

/** The path of a webhook is often what protects it: a secret, as a whole and by its long parts. */
export function secretsOfUrl(address: string): string[] {
  if (!URL.canParse(address)) return [];
  const { hostname, pathname, search, hash } = new URL(address);
  if (/^(?:api|sftp-gateway|localhost)$/.test(hostname)) return [];
  const path = `${pathname}${search}${hash}`.replace(/^\/+/, "");
  return [path, ...path.split(/[/?&=#]+/).filter((part) => part.length >= 12)].filter(
    (part) => part.length >= 6,
  );
}

/** Every address of a JSON document, whatever its key. */
export function urlsOf(text: string): string[] {
  return [...text.matchAll(/"(https?:\/\/[^"\\]+)"/g)].map((match) => match[1] as string);
}

/** The names, hosts and accounts that connectors.json holds, for the other files of the bundle. */
export function namesOfConnectors(text: string): Name[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const names: Name[] = [];
  const keys: Readonly<Record<string, Name["kind"]>> = {
    name: "endpoint",
    host: "host",
    authServId: "host",
    user: "user",
    dir: "folder",
    moveTo: "folder",
    quarantineDir: "folder",
  };
  const walk = (v: unknown, path: readonly string[]) => {
    const key = path.at(-1) ?? "";
    if (typeof v === "string") {
      const kind = Object.hasOwn(keys, key) ? keys[key] : undefined;
      // `/`, `/in` and the folders of the image are nobody's.
      if (kind === "folder" && !/^\/[^/]+\/./.test(v)) return;
      if (kind !== undefined) names.push({ kind, value: v });
      if (key === "url" || key === "consoleUrl") names.push(...namesOfUrl(v));
      return;
    }
    if (Array.isArray(v)) for (const item of v) walk(item, path);
    else if (typeof v === "object" && v !== null) {
      for (const [k, inner] of Object.entries(v)) {
        if (path.at(-2) === "sftpGateway" || path.at(-1) === "sftpGateway") {
          if (["partners", "endpoints", "environments"].includes(key))
            names.push({ kind: "sftp-user", value: k });
        }
        walk(inner, [...path, k]);
      }
    }
  };
  walk(parsed, []);
  return names;
}
