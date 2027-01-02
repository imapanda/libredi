import { readFile } from "node:fs/promises";
import {
  type AlertSettings,
  type AlertStore,
  alertEmail,
  type Channel,
  channelKey,
  checkSettings,
  type Environment,
  findIncidents,
  type Incident,
  type MessageIncident,
  type MessageSnapshot,
  type MessageState,
  type Senders,
  type SendReport,
  sendAlerts,
  tellTogether,
  testAlertEvent,
  undeliveredAcknowledgements,
} from "@libredi/alerts";
import { ArchiveError } from "@libredi/archive";
import { parseInterchanges } from "@libredi/edifact";
import type { Job, SqlClient } from "@libredi/queue";
import { defaultRegistry, errorFields, type Registry } from "@libredi/service-kit";
import { alertDeliveryIdOfKey, alertSenders } from "../pipeline/alerts.ts";
import type { AlertResult } from "../pipeline/handlers.ts";
import type { Archive } from "../pipeline/ports.ts";

/*
 * Who is told when a message needs a person (#420): the sweep of each environment, a job of
 * worker.schedules every minute, finds the failed, stuck and unacknowledged messages with
 * @libredi/alerts and sends each alert once per incident and channel, as a transport.deliver job of
 * the connectors (pipeline/alerts.ts). The settings of an environment are those saved through the
 * api (api.alert_settings, migration 0030), read at each sweep, or else its entry of a file of the
 * configuration folder (#548).
 */

export type Log = (entry: Record<string, unknown>) => void;

/** The alert settings of each environment that has some. */
export type AlertSettingsByEnvironment = ReadonlyMap<Environment, AlertSettings>;

/** A settings file that cannot be used, with every problem found. */
export class AlertSettingsError extends Error {
  override readonly name = "AlertSettingsError";
}

const ENVIRONMENTS: readonly Environment[] = ["test", "production"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** checkSettings asks a webhook for a secret; the worker has none: the connectors' endpoint signs. */
const SIGNED_BY_THE_ENDPOINT = "x".repeat(32);

function unknownKeys(value: Record<string, unknown>, known: readonly string[], where: string) {
  return Object.keys(value)
    .filter((key) => !known.includes(key))
    .map((key) => `${where}: unknown setting ${JSON.stringify(key)}`);
}

function channelOf(value: unknown, where: string, problems: string[]): Channel | undefined {
  if (!isObject(value)) {
    problems.push(`${where}: a channel is an object`);
    return undefined;
  }
  if (value["type"] !== "email" && value["type"] !== "webhook") {
    problems.push(`${where}: type is email or webhook`);
    return undefined;
  }
  if (typeof value["endpoint"] !== "string") {
    problems.push(`${where}: endpoint names the connectors' outbound endpoint that sends it`);
    return undefined;
  }
  if (value["type"] === "email") {
    problems.push(...unknownKeys(value, ["type", "to", "endpoint"], where));
    const to = value["to"];
    if (!Array.isArray(to) || !to.every((address) => typeof address === "string")) {
      problems.push(`${where}: to is a list of email addresses`);
      return undefined;
    }
    return { type: "email", to, endpoint: value["endpoint"] };
  }
  problems.push(...unknownKeys(value, ["type", "url", "endpoint"], where));
  if (typeof value["url"] !== "string") {
    problems.push(`${where}: url is the address the endpoint posts to`);
    return undefined;
  }
  return { type: "webhook", url: value["url"], secret: "", endpoint: value["endpoint"] };
}

/**
 * The settings of a parsed alerts file:
 *
 *     { "consoleUrl": "https://edi.example.org",
 *       "environments": { "production": { "failed": true, "stuckAfterMinutes": 60,
 *         "acknowledgementWithinMinutes": 1440, "channels": [
 *           { "type": "email", "to": ["edi-team@example.org"], "endpoint": "alerts-mail" },
 *           { "type": "webhook", "url": "https://hooks.example.org/edi", "endpoint": "alerts-hook" }
 *         ] } } }
 *
 * Each channel names the connectors' outbound endpoint that sends it (SMTP or webhook): that
 * endpoint holds the server, its credentials and the webhook's signing secret. `url` is only what
 * the alert says it was sent to. Every problem is reported at once, in plain language.
 */
export function parseAlertSettings(document: unknown): Map<Environment, AlertSettings> {
  const problems: string[] = [];
  const settings = new Map<Environment, AlertSettings>();
  if (!isObject(document) || !isObject(document["environments"])) {
    throw new AlertSettingsError(
      'The alert settings are an object with "environments": { "production": {...}, "test": {...} }.',
    );
  }
  problems.push(...unknownKeys(document, ["consoleUrl", "environments"], "the file"));
  const consoleUrl = document["consoleUrl"];
  for (const [environment, value] of Object.entries(document["environments"])) {
    const where = `environments.${environment}`;
    if (!ENVIRONMENTS.includes(environment as Environment)) {
      problems.push(`${where}: the environments are test and production`);
      continue;
    }
    if (!isObject(value)) {
      problems.push(`${where}: settings are an object`);
      continue;
    }
    problems.push(
      ...unknownKeys(
        value,
        ["failed", "stuckAfterMinutes", "acknowledgementWithinMinutes", "consoleUrl", "channels"],
        where,
      ),
    );
    const listed = Array.isArray(value["channels"]) ? (value["channels"] as unknown[]) : [];
    if (!Array.isArray(value["channels"])) problems.push(`${where}: channels is a list`);
    const channels = listed.map((channel, i) =>
      channelOf(channel, `${where}.channels[${i}]`, problems),
    );
    const entry: AlertSettings = {
      environment: environment as Environment,
      failed: (value["failed"] ?? true) as boolean,
      // null says never: only a missing setting takes the default.
      stuckAfterMinutes: ("stuckAfterMinutes" in value ? value["stuckAfterMinutes"] : 60) as
        | number
        | null,
      acknowledgementWithinMinutes: (value["acknowledgementWithinMinutes"] ?? null) as
        | number
        | null,
      consoleUrl: (value["consoleUrl"] ?? consoleUrl) as string,
      channels: channels.filter((channel): channel is Channel => channel !== undefined),
    };
    if (typeof entry.failed !== "boolean") problems.push(`${where}: failed is true or false`);
    if (typeof entry.consoleUrl !== "string") {
      problems.push(`${where}: consoleUrl, here or for the whole file, is the console's address`);
    } else {
      const checked = checkSettings({
        ...entry,
        channels: entry.channels.map((channel) =>
          channel.type === "webhook" ? { ...channel, secret: SIGNED_BY_THE_ENDPOINT } : channel,
        ),
      });
      problems.push(...checked.map((problem) => `${where}: ${problem}`));
    }
    settings.set(entry.environment, entry);
  }
  if (problems.length > 0) {
    throw new AlertSettingsError(`The alert settings cannot be used: ${problems.join("; ")}.`);
  }
  return settings;
}

/** The settings of the file, or undefined when there is no file: then nobody is told. */
export async function loadAlertSettings(
  file: string,
): Promise<Map<Environment, AlertSettings> | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (error) {
    throw new AlertSettingsError(`${file} is not JSON: ${(error as Error).message}`);
  }
  try {
    return parseAlertSettings(document);
  } catch (error) {
    throw new AlertSettingsError(`${file}: ${(error as Error).message}`);
  }
}

/** How long an alert waits before it is tried again after its first failure. */
export const ALERT_RETRY_MS = 5 * 60_000;
/** The longest wait between two tries: how late an alert comes, at most, once its channel answers. */
export const ALERT_RETRY_MOST_MS = 3_600_000;
/** From this many failures on, the worker logs an error: somebody has to look at the channel. */
const MANY_FAILURES = 5;

/**
 * How long an alert that failed `attempts` times waits: twice as long after each, up to
 * {@link ALERT_RETRY_MOST_MS}. It is never given up while its incident lasts (#748): what stops the
 * mail for an hour is often what made the messages fail, and then nobody would be told.
 */
export const alertRetryMs = (attempts: number, first = ALERT_RETRY_MS): number =>
  Math.min(first * 2 ** Math.min(attempts - 1, 20), ALERT_RETRY_MOST_MS);

/**
 * The record of the alerts sent (worker.alert_sends, 0016), in the transaction of a sweep job: each
 * alert is a savepoint, so that a claim, the job that carries the alert and its `sent` commit
 * together with the sweep, and a channel that fails leaves only its failure, to be tried again
 * after {@link alertRetryMs}. A claim never commits as `sending`: it becomes `sent` or `failed` in
 * the same transaction.
 */
export class PgAlertStore implements AlertStore {
  readonly #client: SqlClient;

  constructor(client: SqlClient) {
    this.#client = client;
  }

  async claim(key: string, now: Date, retryAfterMs: number): Promise<boolean> {
    await this.#client.query("SAVEPOINT alert_send");
    const { rows } = await this.#client.query(
      `INSERT INTO worker.alert_sends AS sends (key, status, at, delivery_id)
          VALUES ($1, 'sending', $2, $3)
        ON CONFLICT (key) DO UPDATE
          SET status = 'sending', at = EXCLUDED.at, reason = NULL, attempts = sends.attempts + 1
          WHERE sends.status = 'failed' AND sends.at <= $2::timestamptz - make_interval(secs =>
            least($4::double precision * 2 ^ least(sends.attempts - 1, 20), $5) / 1000)
        RETURNING key`,
      [key, now, alertDeliveryIdOfKey(key), retryAfterMs, ALERT_RETRY_MOST_MS],
    );
    if (rows.length === 0) {
      await this.#client.query("RELEASE SAVEPOINT alert_send");
      return false;
    }
    return true;
  }

  async sent(key: string, now: Date): Promise<void> {
    await this.#client.query(
      "UPDATE worker.alert_sends SET status = 'sent', at = $2 WHERE key = $1",
      [key, now],
    );
    await this.#client.query("RELEASE SAVEPOINT alert_send");
  }

  /** The claim is undone (its job too), and the failure counted as an attempt. */
  async failed(key: string, now: Date, reason: string): Promise<void> {
    await this.#client.query("ROLLBACK TO SAVEPOINT alert_send");
    await this.#client.query(
      `INSERT INTO worker.alert_sends AS sends (key, status, at, delivery_id, reason)
          VALUES ($1, 'failed', $2, $3, $4)
        ON CONFLICT (key) DO UPDATE SET status = 'failed', at = EXCLUDED.at,
          reason = EXCLUDED.reason, attempts = sends.attempts + 1
          WHERE sends.status <> 'sent'`,
      [key, now, alertDeliveryIdOfKey(key), reason.slice(0, 2000)],
    );
    await this.#client.query("RELEASE SAVEPOINT alert_send");
  }
}

/** A sweep looks at the messages received in the last 9 days: an acknowledgement may take a week. */
const WINDOW_MS = 9 * 24 * 3_600_000;
/** Alerts are forgotten after 90 days, long after their messages left the window. */
const FORGET_MS = 90 * 24 * 3_600_000;

interface MessageRow extends Record<string, unknown> {
  id: string;
  state: string;
  since: Date;
  partner: string | null;
  reference: string | null;
  error: { code?: unknown; message?: unknown } | null;
  acknowledgement_requested?: boolean | null;
}

/** A message of a sweep. */
export interface SweptMessage extends MessageSnapshot {
  /** Its interchange asked for a CONTRL, as it was recorded; undefined: not known (#653). */
  readonly acknowledgementRequested?: boolean;
}

const snapshotOf = (row: MessageRow, environment: Environment): SweptMessage => ({
  id: row.id,
  environment,
  state: row.state as MessageState,
  since: new Date(row.since),
  ...(row.partner === null ? {} : { partner: row.partner }),
  ...(row.reference === null ? {} : { reference: row.reference }),
  ...(typeof row.error?.code === "string" && typeof row.error.message === "string"
    ? { error: { code: row.error.code, message: row.error.message } }
    : {}),
  ...(typeof row.acknowledgement_requested === "boolean"
    ? { acknowledgementRequested: row.acknowledgement_requested }
    : {}),
});

/**
 * The messages of an environment that alert under its settings at `now`, as @libredi/alerts reads
 * them: the database leaves out the others, so that a sweep reads the few that matter.
 */
export async function alertMessages(
  client: SqlClient,
  settings: AlertSettings,
  now: Date,
): Promise<SweptMessage[]> {
  const before = (minutes: number | null) =>
    minutes === null ? null : new Date(now.getTime() - minutes * 60_000);
  const environment = settings.environment;
  const { rows } = await client.query<MessageRow>(
    "SELECT id, state, since, partner, reference, error, acknowledgement_requested FROM api.worker_alert_messages($1, $2, $3, $4, $5)",
    [
      environment,
      new Date(now.getTime() - WINDOW_MS),
      settings.failed,
      before(settings.stuckAfterMinutes),
      before(settings.acknowledgementWithinMinutes),
    ],
  );
  return rows.map((row) => snapshotOf(row, environment));
}

/**
 * The messages received whose CONTRL the connectors gave up delivering, in the same days: `since`
 * is when they did, `error` why, and `reference` the interchange whose partner waits.
 */
async function undeliveredMessages(
  client: SqlClient,
  environment: Environment,
  now: Date,
): Promise<MessageSnapshot[]> {
  const { rows } = await client.query<MessageRow>(
    "SELECT * FROM api.worker_undelivered_acknowledgements($1, $2)",
    [environment, new Date(now.getTime() - WINDOW_MS)],
  );
  return rows.map((row) => snapshotOf(row, environment));
}

/** Whether a file is an EDIFACT interchange: it starts with UNA or UNB, after a byte order mark. */
function looksLikeEdifact(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 64)).replace(/^\uFEFF?\s*/, "");
  return head.startsWith("UNA") || head.startsWith("UNB");
}

/**
 * Whether the interchange built for a message asks its partner for a CONTRL (UNB 0031 = 1): only
 * then is an acknowledgement waited for (#572). For one sent before the database recorded it with
 * the interchange (migration 0038). Read from the files of its latest output, as the
 * partner received them, so that a flow changed since does not change the answer. A file that is
 * not EDIFACT asks for nothing (an inbound message's file for the ERP). When in doubt the answer is
 * true, and the alert is kept: no output, a file that is no longer in the archive, an EDIFACT file
 * that cannot be read. Throws when the archive itself fails: the answer is then not known yet.
 */
export async function askedForAcknowledgement(
  client: SqlClient,
  archive: Archive,
  messageId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ sha256: string }>(
    "SELECT sha256 FROM api.worker_output_files($1)",
    [messageId],
  );
  if (rows.length === 0) return true;
  for (const row of rows) {
    let bytes: Uint8Array;
    try {
      bytes = await archive.get(row.sha256);
    } catch (error) {
      // An object that is not there, damaged or misnamed stays so: the alert is kept.
      if (error instanceof ArchiveError && PERMANENT.has(error.code)) return true;
      throw new ArchiveUnreadable(error);
    }
    if (!looksLikeEdifact(bytes)) continue;
    try {
      const { interchanges } = parseInterchanges(bytes);
      if (interchanges.length === 0) return true;
      if (interchanges.some((interchange) => interchange.unb?.text(9) === "1")) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** The failures of the archive that say the same at every read. */
const PERMANENT: ReadonlySet<string> = new Set(["NOT_FOUND", "CORRUPTED", "INVALID_ADDRESS"]);

/** The archive could not be read this time (a disk, a mount, a network): the answer is not known. */
export class ArchiveUnreadable extends Error {
  override readonly name = "ArchiveUnreadable";
  constructor(cause: unknown) {
    super(`the archive could not be read: ${String(cause)}`, { cause });
  }
}

/**
 * The answers of askedForAcknowledgement a sweep keeps: a built interchange never changes. A `true`
 * kept in doubt (a file gone or damaged) stays for the replica's lifetime too.
 */
export const ASKED_KEPT = 200_000;
/** The files a sweep reads at most to find out; the other messages wait for the next sweeps. */
export const ASKED_READS = 2_000;
/** How long a sweep reads at most, in its transaction: a slow archive leaves the rest for later. */
export const ASKED_MS = 5_000;
/** Failures of the archive in a row after which a sweep stops reading: the archive is down. */
export const ASKED_FAILURES = 5;

export interface WaitedFor {
  /** The messages that still alert. */
  readonly messages: MessageSnapshot[];
  /** Delivered messages left for the next sweeps, their answer not known yet. */
  readonly unchecked: number;
  /** The failure of the archive that stopped the reading, if one did. */
  readonly error?: unknown;
}

/**
 * The messages that still alert once the delivered ones whose interchange asked for no CONTRL are
 * left out. The answers are kept in `asked` (oldest out first past ASKED_KEPT). A message not
 * checked yet, past ASKED_READS reads or ASKED_MS in this sweep, is left for the next sweeps. A
 * file the archive cannot give this time keeps its message's alert, unknown, and the reading goes
 * on: one bad file never hides the others. After ASKED_FAILURES in a row the archive is taken as
 * down, and the rest waits. A failure of the database is thrown: the job is tried again.
 */
export async function waitedForAcknowledgement(
  client: SqlClient,
  archive: Archive,
  messages: readonly SweptMessage[],
  asked: Map<string, boolean>,
  clock: () => number = Date.now,
): Promise<WaitedFor> {
  const kept: MessageSnapshot[] = [];
  const started = clock();
  let reads = 0;
  let unchecked = 0;
  let failures = 0;
  let failure: { error: unknown } | undefined;
  for (const message of messages) {
    if (message.state !== "delivered" || message.acknowledgementRequested === true) {
      kept.push(message);
      continue;
    }
    let answer = asked.get(message.id);
    if (answer === undefined) {
      if (failures >= ASKED_FAILURES || reads >= ASKED_READS || clock() - started >= ASKED_MS) {
        unchecked++;
        continue;
      }
      reads++;
      try {
        answer = await askedForAcknowledgement(client, archive, message.id);
        failures = 0;
      } catch (error) {
        if (!(error instanceof ArchiveUnreadable)) throw error;
        failures++;
        failure = { error: error.cause };
        kept.push(message);
        continue;
      }
      if (asked.size >= ASKED_KEPT) {
        const oldest = asked.keys().next();
        if (!oldest.done) asked.delete(oldest.value);
      }
      asked.set(message.id, answer);
    }
    if (answer) kept.push(message);
  }
  return { messages: kept, unchecked, ...(failure === undefined ? {} : { error: failure.error }) };
}

/** What the store keeps of an alert sent to a channel (worker.alert_sends). */
export interface AlertRecord {
  readonly status: "sending" | "sent" | "failed";
  readonly attempts: number;
  readonly at: Date;
}

/**
 * Whether the store claims an alert now, as PgAlertStore.claim decides: never tried, or failed and
 * past its retry delay. The sweep leaves out the incidents none of whose alerts can be claimed
 * (#605); a test holds the two to the same answers.
 */
export function claimableNow(record: AlertRecord | undefined, now: Date): boolean {
  return (
    record === undefined ||
    (record.status === "failed" &&
      now.getTime() - record.at.getTime() >= alertRetryMs(record.attempts))
  );
}

export interface AlertSweepOptions {
  /** The settings of the file, for the environments that have none saved through the api. */
  readonly settings: AlertSettingsByEnvironment;
  readonly archive: Archive;
  readonly log: Log;
  readonly now?: () => Date;
  readonly registry?: Registry;
}

/**
 * What Prometheus is told of the in-app alerts (#457): when each environment was last swept, and
 * the alerts sent or not. The rules LibrediAlertSweepStopped and LibrediAlertsNotDelivered of
 * infra/observability read them, so that a sweep that stopped, or alerts that do not leave, reach
 * the operator through Alertmanager.
 */
function alertMetrics(registry: Registry = defaultRegistry) {
  const metrics = {
    swept: registry.gauge(
      "libredi_alert_sweep_timestamp_seconds",
      "When the worker last swept an environment for messages that need a person.",
      ["environment"],
    ),
    alerts: registry.counter(
      "libredi_alerts_total",
      "In-app alerts handed to the connectors (sent) or that could not be (failed), by environment.",
      ["environment", "outcome"],
    ),
    undelivered: registry.counter(
      "libredi_alert_deliveries_failed_total",
      "In-app alerts that the connectors could not deliver (their endpoint, mail relay or webhook refused them).",
    ),
  };
  // At 0 from the start: a counter that appears at 1 hides its first failure from increase().
  metrics.undelivered.inc(undefined, 0);
  for (const environment of ["test", "production"]) {
    metrics.alerts.inc({ environment, outcome: "sent" }, 0);
    metrics.alerts.inc({ environment, outcome: "failed" }, 0);
  }
  return metrics;
}

/** The rows one statement records, of the incidents told together. */
const TOLD_AT_ONCE = 5_000;

/**
 * After an alert that tells of many incidents (tellTogether) went to a channel in this sweep,
 * records them as told there, by its delivery: none is told again, unless that delivery fails. Not
 * the stuck ones: one that stays once the others have moved on is an incident of its own.
 */
async function recordTold(
  client: SqlClient,
  group: MessageIncident,
  of: readonly MessageIncident[],
  channel: Channel,
  now: Date,
): Promise<void> {
  if (group.kind === "stuck") return;
  const to = channelKey(channel);
  const key = `${group.id}:${to}`;
  for (let from = 0; from < of.length; from += TOLD_AT_ONCE) {
    await client.query(
      `INSERT INTO worker.alert_sends AS sends (key, status, at, delivery_id)
        SELECT told.key, 'sent', $2, $3 FROM unnest($1::text[]) AS told (key)
          WHERE EXISTS (SELECT FROM worker.alert_sends WHERE key = $4 AND status = 'sent' AND at = $2)
        ON CONFLICT (key) DO UPDATE SET status = 'sent', at = EXCLUDED.at,
          delivery_id = EXCLUDED.delivery_id, attempts = sends.attempts + 1
          WHERE sends.status = 'failed'`,
      [
        of.slice(from, from + TOLD_AT_ONCE).map((incident) => `${incident.id}:${to}`),
        now,
        alertDeliveryIdOfKey(key),
        key,
      ],
    );
  }
}

/**
 * The settings a sweep of `environment` uses: those saved through the api, read now so that a
 * change applies within a minute without a restart, or else the environment's entry of the file.
 * The api checks what it saves; settings it saved that this worker cannot use (a row edited by
 * hand, or by a newer api) are logged, and the sweep falls back on the file.
 */
export async function sweepSettings(
  client: SqlClient,
  environment: Environment,
  file: AlertSettingsByEnvironment,
  log: Log,
): Promise<{ readonly settings: AlertSettings; readonly saved: boolean } | undefined> {
  const { rows } = await client.query<{ settings: unknown }>(
    "SELECT api.worker_alert_settings($1) AS settings",
    [environment],
  );
  const saved = rows[0]?.settings;
  if (saved !== null && saved !== undefined) {
    try {
      const settings = parseAlertSettings({ environments: { [environment]: saved } }).get(
        environment,
      );
      if (settings !== undefined) return { settings, saved: true };
    } catch (error) {
      log({
        level: "error",
        msg: "the alert settings saved through the api cannot be used: the sweep uses the file's",
        environment,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const settings = file.get(environment);
  return settings === undefined ? undefined : { settings, saved: false };
}

/**
 * The handler of `alerts.sweep`: the incidents of the job's environment, each sent once per channel
 * in the job's transaction, with its settings ({@link sweepSettings}). An environment without
 * settings or channels sends nothing. One sweep
 * per environment at a time (an advisory lock of the transaction): a sweep that finds another still
 * running leaves it the work. The incidents left out are those that no channel can be sent now: sent,
 * or failed and not yet due for a retry. Many of a kind are told in one alert (#834), by
 * partner, so that a long list never hides a new one (#605).
 */
export function createAlertSweep(options: AlertSweepOptions) {
  // Whether each delivered message's interchange asked for a CONTRL, for the replica's lifetime.
  const asked = new Map<string, boolean>();
  const metrics = alertMetrics(options.registry);
  return async (job: Job, client: SqlClient): Promise<void> => {
    const environment = job.environment as Environment;
    const found = await sweepSettings(client, environment, options.settings, options.log);
    // The environment is one of the envelope's two: a bounded label.
    const swept = () => metrics.swept.set({ environment }, Math.floor(Date.now() / 1000));
    if (found === undefined || found.settings.channels.length === 0) {
      swept();
      return;
    }
    const { settings } = found;
    const { rows: lock } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      [`libredi.alerts.sweep.${environment}`],
    );
    if (lock[0]?.locked !== true) return;
    const now = options.now?.() ?? new Date();
    const senders = alertSenders({ client, archive: options.archive, environment, now: () => now });
    // Test alerts go to the channels saved through the api, which the api counted: a request
    // waits while the file's settings are used.
    if (found.saved) await sendTestAlerts(client, settings, senders, options.log);
    const { messages, unchecked, error } = await waitedForAcknowledgement(
      client,
      options.archive,
      await alertMessages(client, settings, now),
      asked,
    );
    if (error !== undefined) {
      options.log({
        level: "warn",
        msg: "cannot read the archive to know whether delivered messages wait for a CONTRL: their alerts are kept, and after failures in a row the others wait for the next sweep",
        environment,
        unchecked,
        ...errorFields(error),
      });
    } else if (unchecked > 0) {
      options.log({
        level: "info",
        msg: "delivered messages whose request for an acknowledgement is read at the next sweeps",
        environment,
        unchecked,
      });
    }
    const incidents = [
      ...findIncidents(messages, settings, now),
      ...undeliveredAcknowledgements(await undeliveredMessages(client, environment, now), settings),
    ];
    const keys = (incident: Incident) =>
      settings.channels.map((channel) => `${incident.id}:${channelKey(channel)}`);
    // What each alert of these incidents became: the store claims a key never tried, or one that
    // failed and is due for a retry (PgAlertStore.claim); nothing else.
    const { rows: records } = await client.query<{
      key: string;
      status: AlertRecord["status"];
      attempts: number;
      at: Date;
    }>("SELECT key, status, attempts, at FROM worker.alert_sends WHERE key = ANY($1)", [
      incidents.flatMap(keys),
    ]);
    const recorded = new Map(records.map((row) => [row.key, row]));
    const claimable = (key: string) => claimableNow(recorded.get(key), now);
    // Many of a kind are told together, once an hour: a few alerts a sweep, whatever waits. Channel
    // by channel, each what it can be sent now: one that refuses an alert has it again, and the
    // others, which had it, do not.
    let sent = 0;
    const failed: SendReport["failed"][number][] = [];
    for (const channel of settings.channels) {
      const pending = incidents.filter((incident) =>
        claimable(`${incident.id}:${channelKey(channel)}`),
      );
      const told = tellTogether(pending, now);
      const report = await sendAlerts(
        told.incidents,
        { ...settings, channels: [channel] },
        { store: new PgAlertStore(client), senders, now, retryAfterMs: ALERT_RETRY_MS },
      );
      for (const incident of told.incidents) {
        const of = told.groups.get(incident.id);
        if (of !== undefined) await recordTold(client, incident, of, channel, now);
      }
      sent += report.sent;
      failed.push(...report.failed);
    }
    if (sent > 0) metrics.alerts.inc({ environment, outcome: "sent" }, sent);
    if (failed.length > 0) metrics.alerts.inc({ environment, outcome: "failed" }, failed.length);
    if (sent > 0 || failed.length > 0) {
      options.log({
        level: failed.length > 0 ? "warn" : "info",
        msg: "alerts sent",
        environment,
        sent,
        failed,
      });
    }
    await client.query("DELETE FROM worker.alert_sends WHERE at < $1", [
      new Date(now.getTime() - FORGET_MS),
    ]);
    // Before the job's transaction commits: a commit that fails leaves a sweep counted that the
    // next minute does again, which is rare and harmless for an alert on sweeps that stop.
    swept();
  };
}

/**
 * The test alerts asked for the environment (api.alert_tests, migration 0030), taken in the
 * sweep's transaction and sent to each channel like any alert: an email or a webhook event of kind
 * `test`, through the connectors. A sweep that rolls back leaves them for the next one.
 */
async function sendTestAlerts(
  client: SqlClient,
  settings: AlertSettings,
  senders: Senders,
  log: Log,
): Promise<void> {
  const { rows } = await client.query<{ id: string; requested_at: Date }>(
    "SELECT id, requested_at FROM api.worker_take_alert_tests($1)",
    [settings.environment],
  );
  for (const test of rows) {
    const event = testAlertEvent({ id: test.id, requestedAt: test.requested_at }, settings);
    let sent = 0;
    for (const channel of settings.channels) {
      // A savepoint per channel: a channel that cannot be sent is logged, and neither the other
      // channels nor the sweep's incidents are held back by it. The request stays taken.
      await client.query("SAVEPOINT test_alert");
      try {
        if (channel.type === "email") {
          await senders.mail.send(alertEmail(event, channel.to), channel);
        } else await senders.webhook(channel, event);
        await client.query("RELEASE SAVEPOINT test_alert");
        sent++;
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT test_alert");
        log({
          level: "error",
          msg: "a test alert could not be sent to a channel",
          environment: settings.environment,
          alertId: test.id,
          endpoint: channel.endpoint,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // A test that reached no channel says so: the request is taken, and a new one is needed.
    log(
      sent === 0
        ? {
            level: "warn",
            msg: "test alert not sent to any channel",
            environment: settings.environment,
            alertId: test.id,
            channels: settings.channels.length,
          }
        : {
            level: "info",
            msg: "test alert sent",
            environment: settings.environment,
            alertId: test.id,
            channels: sent,
          },
    );
  }
}

/**
 * What the connectors say of the delivery of an alert: a failure makes it `failed`, and the next
 * sweep that still finds its incident sends it again, after the retry delay.
 */
export function alertResult(log: Log, registry?: Registry): AlertResult {
  const { undelivered } = alertMetrics(registry);
  return async (deliveryId, outcome, error, client) => {
    if (outcome === "delivered") {
      log({ level: "debug", msg: "alert delivered", deliveryId });
      return;
    }
    undelivered.inc();
    const reason = `${error?.code ?? "DELIVERY_FAILED"}: ${error?.message ?? "the connectors could not deliver it"}`;
    const { rows } = await client.query<{ attempts: number }>(
      "UPDATE worker.alert_sends SET status = 'failed', at = now(), reason = $2 WHERE delivery_id = $1 AND status = 'sent' RETURNING attempts",
      [deliveryId, reason.slice(0, 2000)],
    );
    if (rows.length === 0) {
      // A test alert (#548), which is not sent again, or an alert the sweeps no longer track.
      log({
        level: "warn",
        msg: "an alert was not delivered, and is not sent again (a test alert, or one the sweeps no longer track): check the endpoint of its channel",
        deliveryId,
        error,
      });
      return;
    }
    // Of an alert that told of many, whose own record is new each hour: the most tried of them.
    const attempts = rows.reduce((most, row) => Math.max(most, row.attempts), 1);
    log({
      ...(attempts >= MANY_FAILURES
        ? {
            level: "error",
            msg: "an alert was not delivered, again: check the endpoint of its channel; it is sent again while its incident lasts",
          }
        : { level: "warn", msg: "an alert was not delivered; it is sent again" }),
      deliveryId,
      attempts,
      againInMinutes: alertRetryMs(attempts) / 60_000,
      error,
    });
  };
}
