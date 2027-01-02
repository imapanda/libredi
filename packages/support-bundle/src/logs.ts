import type { Known } from "./known.ts";
import { LONGEST_LINE, opaqueRuns, scrubText, visible } from "./text.ts";

/*
 * The lines a container logged. Libredi's own logs quote nothing of a document from `info` up (ADR
 * 14), but they name partners and messages, a debug line quotes what it likes, and PostgreSQL, Caddy
 * and SFTPGo have rules of their own. So a line keeps the fields of a list, and nothing else: a field
 * that a later version adds is removed until someone adds it here.
 */

/** Ids made by Libredi: they say nothing outside its database, and follow a message. */
export const IDS: ReadonlySet<string> = new Set([
  ...["traceId", "spanId", "messageId", "correlationId", "deliveryId", "jobId", "alertId", "reqId"],
  ...["id", "tokenId", "revokedTokenId", "flowId", "productionFlowId", "partnerId", "endpointId"],
  ...["replayOf", "incident", "requestId", "traceparent", "mappingId", "environmentId"],
]);
const ID = /^(?:[0-9a-f-]{1,55}|\d{1,12}|[a-z]{1,20}-[0-9]{1,12}|[a-z]{1,20}:[0-9a-f-]{36})$/i;
/** These are 16 or 32 random digits by their standard (W3C Trace Context), and no secret. */
export const TRACE_FIELDS = ["traceId", "spanId", "traceparent"] as const;

/** An id as it is, unless it is known, or looks like a key: a caller chooses some of them. */
function id(known: Known, key: string, text: string): string {
  if (!ID.test(text)) return known.alias("id", text);
  // As long as a phone or an account number: by a pseudonym, which follows a message as well.
  if (/^\d{8,}$/.test(text)) return pseudonym(known, "id", text);
  if (TRACE_FIELDS.some((field) => field === key)) return text;
  const replaced = known.replace(text);
  return replaced !== text || opaqueRuns(text).length === 0 ? replaced : known.alias("id", text);
}

/** Fields whose values are words of the code: a state, a queue, the name of an error. */
const WORDS = new Set([
  ...["time", "ts", "level", "service", "errorName", "errorCode", "code", "queue", "type", "kind"],
  ...[
    "outcome",
    "state",
    "from",
    "to",
    "fromState",
    "toState",
    "check",
    "signal",
    "reason",
    "action",
  ],
  ...["environment", "environments", "role", "method", "status", "route", "version", "protocol"],
  ...[
    "proto",
    "logger",
    "component",
    "sender",
    "event",
    "step",
    "currentKey",
    "failed",
    "severity",
  ],
  ...["transport", "direction", "schedule", "phase"],
]);
const WORD_VALUE = /^[A-Za-z0-9_.:+*/ -]{1,100}$/;

/** Names that mean something to the installation: the same pseudonym everywhere. */
const NAMES: Readonly<Record<string, string>> = {
  endpoint: "endpoint",
  name: "name",
  partner: "partner",
  flow: "flow",
  mapping: "mapping",
  username: "sftp-user",
  user: "user",
};
const SENTENCES = new Set(["msg", "message"]);
const PATHS = new Set(["url", "uri", "path"]);

/** The services whose sentences are constants of Libredi's own code. */
const OWN = new Set(["api", "worker", "translator", "connectors", "mcp", "web", "migrate"]);

/**
 * A sentence of another program, which can quote a value, a file or a person. First the secrets and the
 * addresses, which are told by their whole shape: the rules for quotes and paths would take them apart,
 * and nothing would know what is left.
 */
function foreign(known: Known, sentence: string, schema = false): string {
  const quoted = scrubText(known, sentence)
    .replace(/\\?"((?:[^"\\]|\\[^"])*)\\?"/g, (_, held: string) =>
      quotedValue(known, held, '"', schema),
    )
    .replace(/(?<![\w])'([^']*)'/g, (_, held: string) => quotedValue(known, held, "'", schema));
  // A path goes with what follows it, up to what went wrong (`: permission denied`): a partner chooses
  // the names of its files, which can hold spaces, and nothing says where such a name ends.
  // The name of a partner's file without its folder: what ends as the files of EDI do.
  const unnamed = quoted.replace(
    /(?<![\w/\][.-])[^\s"',;:()[\]/]{1,200}\.(?:edi|edifact|x12|idoc|xml|csv|txt|dat|pdf|zip|gz|pgp|gpg|p7m)(?![\w-])/gi,
    "[path]",
  );
  // The slashes of an address that was replaced (`https://[host-1]/[path]`) begin no path.
  return unnamed.replace(
    /(?<![\w\]/:])\/+(?:(?!: )[^\r\n]){1,16384}|(?<=:)\/(?!\/)(?:(?!: )[^\r\n]){1,16384}/g,
    "[path]",
  );
}

/**
 * What quotes hold is a value, unless it is a pseudonym or, in a sentence of PostgreSQL, a name of the
 * schema (a table, an index), which says what failed.
 */
function quotedValue(known: Known, held: string, quote: string, schema: boolean): string {
  const replaced = known.replace(held);
  const kept =
    (schema && /^[a-z]+(?:_[a-z0-9]+)+$/.test(held)) ||
    /^\[[a-z-]+-(?:\d+|[0-9a-f]{6})\]$/.test(replaced);
  return `${quote}${kept ? replaced : "[removed]"}${quote}`;
}

/** The roles that the installation makes. */
const ROLES = /^(?:postgres|libredi(?:_[a-z_]{1,40})?|sftpgo)$/;

/**
 * A sentence of PostgreSQL: what it could not read, and the user who could not log in, are whatever a
 * client sent, even when they look like a name of the schema.
 */
function ofPostgres(known: Known, sentence: string): string {
  const without = sentence
    .replace(/^(invalid input (?:syntax|value) for [\w ]{1,80}): .*/, "$1: [removed]")
    .replace(/\b(user|role|database) "([^"]*)"/g, (match, what: string, name: string) =>
      ROLES.test(name) ? match : `${what} "[removed]"`,
    );
  return foreign(known, without, true);
}

/** The words of the routes of the api, the MCP server, the console and the health checks. */
const ROUTE_WORDS = new Set([
  ...["api", "mcp", "v1", "auth", "me", "tokens", "rotation", "environments", "test", "production"],
  ...["partners", "endpoints", "secrets", "samples", "library", "validate", "specifications"],
  ...[
    "mappings",
    "versions",
    "run",
    "flows",
    "promotion",
    "check",
    "messages",
    "replay",
    "replays",
  ],
  ...["archived", "content", "counts", "history", "files", "audit", "alert-settings", "alerts"],
  ...["acknowledge", "usage", "healthz", "readyz", "metrics", "openapi.json", "assets", "hooks"],
  ...["sftpgo", "upload"],
]);
const ROUTE_ID = /^(?:\d{1,7}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** The path of a request without its query, and with only the words of the routes and the ids. */
export function requestPath(known: Known, path: string): string {
  const [route = ""] = path.split(/[?#]/, 1);
  const shown = route
    .split("/")
    .map((part) => {
      if (part === "" || ROUTE_WORDS.has(part)) return part;
      if (ROUTE_ID.test(part)) return known.replace(part);
      // The pseudonym that the id has in the other lines.
      return pseudonym(known, /^\d+$/.test(part) ? "id" : "part", part);
    })
    .join("/");
  return route.length === path.length ? shown : `${shown}?[query]`;
}

/** The numbers that are a time, in seconds or milliseconds. */
export const TIMES = ["time", "ts"] as const;

function field(known: Known, own: boolean, key: string, value: unknown, depth: number): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (IDS.has(key) && Number.isSafeInteger(value) && value >= 1e7)
      return pseudonym(known, "id", String(value));
    const plain = TIMES.some((time) => time === key) || Math.abs(value) < 1e7;
    return plain && !known.has(String(value)) ? value : "[number]";
  }
  if (Array.isArray(value)) {
    return depth > 3
      ? "[removed]"
      : value.slice(0, 50).map((v) => field(known, own, key, v, depth + 1));
  }
  if (typeof value === "object")
    return depth > 3 ? "[removed]" : object(known, own, value, depth + 1);
  const text = String(value);
  if (IDS.has(key)) return id(known, key, text);
  if (WORDS.has(key)) return WORD_VALUE.test(text) ? scrubText(known, text) : "[removed]";
  if (SENTENCES.has(key)) return own ? scrubText(known, text) : foreign(known, text);
  if (PATHS.has(key)) return requestPath(known, text);
  const kind = Object.hasOwn(NAMES, key) ? NAMES[key] : undefined;
  if (kind !== undefined) return pseudonym(known, kind, text);
  return "[removed]";
}

/** The pseudonym of a name, known or met here for the first time. */
export function pseudonym(known: Known, kind: string, name: string): string {
  const replaced = known.replace(name);
  return /^\[[a-z-]+-\d+\]$/.test(replaced) || replaced === "[secret]"
    ? replaced
    : known.alias(kind, name);
}

/** Keys are written by the code of the program, but one made from data is replaced like a value. */
const KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,40}$/;

function object(known: Known, own: boolean, value: object, depth = 0): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      KEY.test(key) && !known.has(key) ? key : known.alias("key", key),
      field(known, own, key, v, depth),
    ]),
  );
}

const POSTGRES_LINE =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})? [A-Z]{1,5}) (\[\d{1,10}\]) ([A-Z]{1,10}[0-9]?): {1,2}(\S.{0,4000})$/;
/**
 * The sentences of PostgreSQL that say what is wrong with the installation. Any other one, and what it
 * adds to an error (DETAIL, STATEMENT...), can hold the values of a statement.
 */
const POSTGRES_SENTENCES =
  /^(?:starting PostgreSQL|listening on|database system |received |shutting down|background worker|checkpoint|restartpoint|aborting any|terminating |server process|all server processes|process \d+ |connection |could not |no space left|out of |too many |sorry, too many|remaining connection|deadlock detected|canceling |unexpected EOF|password authentication failed|role |no pg_hba|relation |column |function |permission denied|duplicate key|null value in column|insert or update on table|update or delete on table|new row for relation|value too long|invalid input syntax for type|syntax error at or near|automatic |logical |recovered |redo |invalid page|incorrect |corrupt|PANIC)/;

/** A stack frame of Node.js: a function, and a place in the files of the image. */
const FRAME =
  /^\s{1,20}at (?:async )?([\w.$<>]{1,100})(?: \[as [\w.$]{1,60}\])? \(((?:file:\/\/\/app|node:|\/app)[\w./:-]{1,300})\)$/;

/** One line of a service, as `docker compose logs --no-log-prefix` gives it. */
export function redactLogLine(known: Known, service: string, line: string): string {
  if (line.length > LONGEST_LINE) return `[a line of ${line.length} characters, removed]`;
  const own = OWN.has(service);
  const text = visible(line).trimEnd();
  if (text === "") return "";
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null)
        return JSON.stringify(object(known, own, parsed));
    } catch {
      // Cut short, or not JSON: a line of text like another.
    }
    return `[a line of ${text.length} characters that is not JSON, removed]`;
  }
  if (service === "postgres") {
    const [, at, pid, severity = "", sentence = ""] = POSTGRES_LINE.exec(text) ?? [];
    if (at === undefined) return `[a line of ${text.length} characters, removed]`;
    const shown =
      POSTGRES_SENTENCES.test(sentence) &&
      !/^(?:DETAIL|STATEMENT|CONTEXT|QUERY|HINT|LOCATION)$/.test(severity);
    return `${at} ${pid} ${severity}: ${shown ? ofPostgres(known, sentence) : "[removed]"}`;
  }
  // The one-shot that migrates the database writes sentences: what it applied, or why it stopped.
  if (
    service === "migrate" &&
    /^(?:applied|nothing to apply|the database also|environment|login role|libredi-migrate:)(?= |$)/.test(
      text,
    )
  ) {
    return ofPostgres(known, text);
  }
  // The stack of a crash: where, and never why, which can quote a document.
  const frame = FRAME.exec(text);
  if (frame !== null) return `    at ${known.replace(frame[1] as string)} (${frame[2]})`;
  const error = /^(?:Uncaught )?([A-Z]\w{0,60}(?:Error|Exception))\b/.exec(text);
  if (error !== null) return `${known.replace(error[1] as string)}: [removed]`;
  return `[a line of ${text.length} characters that is not JSON, removed]`;
}
