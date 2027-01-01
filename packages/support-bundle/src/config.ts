import type { Known, Name } from "./known.ts";
import { pseudonym } from "./logs.ts";

/*
 * The configuration: its structure, and the values that say how Libredi behaves. What says where it
 * connects, as whom, with what and for whom is replaced.
 */

/** Settings of `.env` that hold a choice, not a name or a secret. Every other one only shows that it is set. */
const PLAIN_SETTINGS =
  /^(?:COMPOSE_(?:FILE|PROFILES)|LIBREDI_(?:VERSION|UID|GID|PORT|SFTP_(?!HOST)\w+|TLS_BIND|HSTS_MAX_AGE|RETENTION_APPLY|POSTGRES_MAX_CONNECTIONS|PROXY_\w+|API_(?:DATABASE_CONNECTIONS|REQUEST\w*|HEADERS_TIMEOUT_MS|KEEP_ALIVE_TIMEOUT_MS|ROUTE_TIMEOUT_MS)|PARTNER_\w+|WORKER_(?:CONCURRENCY|\w+_MS))|LOG_LEVEL|METRICS_PORT)$/;
const PLAIN_VALUE = /^[A-Za-z0-9_.:,/ -]{0,200}$/;

/** `.env`: each setting, with its value when it is a choice, and only whether it is set otherwise. */
export function redactEnv(known: Known, text: string): string {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (match === null) continue;
    const name = match[1] as string;
    const value = (match[2] as string).trim().replace(/^(["'])(.*)\1$/, "$2");
    const shown =
      value === ""
        ? ""
        : PLAIN_SETTINGS.test(name) && PLAIN_VALUE.test(value) && !known.has(value)
          ? value
          : "[set]";
    lines.push(`${known.has(name) ? "[removed]" : name}=${shown}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Keys of the configuration files whose text is one of a few words, or a duration. */
const WORD_KEYS = new Set([
  ...[
    "$schema",
    "kind",
    "environment",
    "tls",
    "requireAuthentication",
    "queue",
    "interval",
    "after",
  ],
  ...["timeout", "pickup", "markerSuffix", "body", "foreignWait", "type", "direction", "level"],
  ...["hostKeyAlgorithms", "schemaVersion", "env"],
]);
/** Every other key of connectors.json, alerts.json and retention.json. */
const OTHER_KEYS = new Set([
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
  ...["default", "documents"],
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
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) {
    // The objects of a list (the endpoints, the channels) have keys of their own.
    return v.map((item) => value(known, typeof item === "object" ? "" : key, item));
  }
  if (typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v).map(([k, inner]) => {
        // A kind of document (invoice), in retention.json.
        const plain =
          WORD_KEYS.has(k) ||
          OTHER_KEYS.has(k) ||
          (key === "documents" && /^[a-z]+(?:-[a-z]+)*$/.test(k));
        // The keys of these maps are users of the SFTP gateway, whatever word they are.
        const users =
          ["partners", "endpoints", "environments"].includes(key) && !isEnvironments(key, k);
        return [
          plain && !users ? k : pseudonym(known, users ? "sftp-user" : "key", k),
          value(known, users && !plain ? key : k, inner),
        ];
      }),
    );
  }
  const text = String(v);
  if (WORD_KEYS.has(key) && /^[A-Za-z0-9_.:-]{1,64}$/.test(text)) return known.replace(text);
  // How long something is kept (P6Y).
  if (/^P(?:\d+[YMWD])+$/.test(text)) return text;
  if (key === "environments" && /^(?:test|production)$/.test(text)) return text;
  const kind = Object.hasOwn(NAME_KEYS, key) ? NAME_KEYS[key] : undefined;
  return kind === undefined ? "[removed]" : pseudonym(known, kind, text);
}
/** `environments` of alerts.json and retention.json has the environments as its keys. */
const isEnvironments = (key: string, k: string) =>
  key === "environments" && (k === "test" || k === "production");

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

/** `compose.override.yaml`: its keys, and the values that are numbers, sizes or switches. */
export function redactYaml(known: Known, text: string): string {
  const safe = (v: string) =>
    /^(?:["']?(?:true|false|null|yes|no|on|off|\{\}|\[\]|[0-9][0-9.]*(?:[kmg]i?b?|ms|s|m|h)?)["']?)?$/i.test(
      v,
    );
  const lines: string[] = [];
  let folded = -1;
  for (const line of text.split("\n")) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const indent = line.search(/\S/);
    // The lines of a block of text (`|`, `>`) are a value.
    if (folded >= 0 && indent > folded) continue;
    folded = -1;
    const match = /^(\s*(?:-\s+)*)(?:(["']?[A-Za-z_][\w.-]*["']?):(?:\s+(.*))?|(.*))$/.exec(line);
    const [, lead = "", key, scalar = "", item] = match ?? [];
    if (key !== undefined) {
      if (/^[|>][+-]?\d?\s*$/.test(scalar)) folded = indent;
      const shown = scalar === "" ? "" : ` ${safe(scalar.trim()) ? scalar.trim() : "[removed]"}`;
      lines.push(`${lead}${known.has(key) ? "[removed]" : key}:${shown}`);
    } else {
      lines.push(`${lead}${safe((item ?? "").trim()) ? (item ?? "").trim() : "[removed]"}`);
    }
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
