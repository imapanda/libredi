import type { Known } from "./known.ts";
import { scrubText } from "./text.ts";

/*
 * The lines a container logged. Libredi's own logs quote nothing of a document from `info` up (ADR
 * 14), but they name partners and messages, a debug line quotes what it likes, and PostgreSQL, Caddy
 * and SFTPGo have rules of their own. So a line keeps the fields of a list, and nothing else: a field
 * that a later version adds is removed until someone adds it here.
 */

/** Ids made by Libredi: they say nothing outside its database, and follow a message. */
const IDS = new Set([
  ...["traceId", "spanId", "messageId", "correlationId", "deliveryId", "jobId", "alertId", "reqId"],
  ...["id", "tokenId", "revokedTokenId", "flowId", "productionFlowId", "partnerId", "endpointId"],
  ...["replayOf", "incident", "requestId", "traceparent", "mappingId", "environmentId"],
]);
const ID = /^(?:[0-9a-f-]{1,55}|\d{1,12}|[a-z]+-[0-9]{1,12}|[a-z]+:[0-9a-f-]{36})$/i;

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

/** A sentence of another program, which can quote a value, a file or a person. */
function foreign(known: Known, sentence: string): string {
  // First what quotes hold: a name with a space in it would be cut by the rules that follow.
  const quoted = sentence
    .replace(/\\?"((?:[^"\\]|\\[^"])*)\\?"/g, (_, held: string) => quotedValue(known, held, '"'))
    .replace(/(?<![\w])'([^']*)'/g, (_, held: string) => quotedValue(known, held, "'"));
  return scrubText(known, quoted.replace(/(?<![\w\]])\/(?:[^\s"',;:)\]]+)/g, "[path]"));
}

/** A name of the schema (a table, an index, a role) says what failed; anything else is a value. */
function quotedValue(known: Known, held: string, quote: string): string {
  const replaced = known.replace(held);
  const kept = /^[a-z]+(?:_[a-z0-9]+)+$/.test(held) || /^\[[a-z-]+-\d+\]$/.test(replaced);
  return `${quote}${kept ? replaced : "[removed]"}${quote}`;
}

/** The path of a request without its query, and with only its words and ids. */
export function requestPath(known: Known, path: string): string {
  const [route = ""] = path.split(/[?#]/);
  const shown = route
    .split("/")
    .map((part) =>
      part === "" ||
      /^(?:[a-z][a-z-]{0,30}|v\d+|\d{1,12}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(part)
        ? known.replace(part)
        : known.alias("part", part),
    )
    .join("/");
  return route.length === path.length ? shown : `${shown}?[query]`;
}

function field(known: Known, own: boolean, key: string, value: unknown, depth: number): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number")
    return Math.abs(value) >= 1e8 && key !== "time" && key !== "ts" ? "[number]" : value;
  if (Array.isArray(value)) {
    return depth > 3
      ? "[removed]"
      : value.slice(0, 50).map((v) => field(known, own, key, v, depth + 1));
  }
  if (typeof value === "object")
    return depth > 3 ? "[removed]" : object(known, own, value, depth + 1);
  const text = String(value);
  if (IDS.has(key)) return ID.test(text) ? text : "[removed]";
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

/** What PostgreSQL adds to an error: the values, the statement. */
const POSTGRES_QUOTES = /\b(DETAIL|STATEMENT|CONTEXT|QUERY|HINT|LOCATION):\s/;
const POSTGRES_LINE =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? \S+) (\[\d+\]) (?:\S+ )??([A-Z]+[0-9]?):\s+(.*)$/;

/** One line of a service, as `docker compose logs --no-log-prefix` gives it. */
export function redactLogLine(known: Known, service: string, line: string): string {
  const own = OWN.has(service);
  const text = line.trimEnd();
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
    if (POSTGRES_QUOTES.test(`${severity}: `)) return `${at} ${pid} ${severity}: [removed]`;
    return `${at} ${pid} ${severity}: ${foreign(known, sentence)}`;
  }
  // The one-shot that migrates the database writes sentences: what it applied, or why it stopped.
  if (
    service === "migrate" &&
    /^(?:applied|nothing to apply|the database also|environment|login role|libredi-migrate:)(?= |$)/.test(
      text,
    )
  ) {
    return foreign(known, text);
  }
  // The stack of a crash: where, and never why, which can quote a document.
  const frame =
    /^\s+at (?:async )?([\w.$<>[\] ]{1,100}?)(?: \[as \w+\])? ?\(?((?:file:\/\/\/app|node:|\/app)[\w./:-]+)\)?$/.exec(
      text,
    );
  if (frame !== null) return `    at ${frame[1]} (${frame[2]})`;
  const error = /^(?:Uncaught )?([A-Z]\w{0,60}(?:Error|Exception))\b/.exec(text);
  if (error !== null) return `${error[1]}: [removed]`;
  return `[a line of ${text.length} characters that is not JSON, removed]`;
}
