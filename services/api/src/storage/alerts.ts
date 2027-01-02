import {
  type AlertSettings,
  checkSettings,
  type Environment,
  type MessageState,
} from "@libredi/alerts";
import type pg from "pg";
import { z } from "zod";
import type {
  Acknowledgement,
  AcknowledgementStore,
  AlertCandidates,
  AlertMessage,
  AlertMessageSource,
} from "../alerts/incidents.ts";
import { MAX_CANDIDATES } from "../alerts/incidents.ts";
import {
  type AlertOutbox,
  type AlertSettingsRepository,
  type SavedAlertSettings,
  SIGNED_BY_THE_ENDPOINT,
  type TestAlert,
} from "../alerts/service.ts";

import { sharedPool } from "./transaction.ts";

/*
 * What the console's list of alerts reads and writes on PostgreSQL, as libredi_api: the messages
 * the worker's sweeps look at (the rules of api.worker_alert_messages, migration 0016, on the
 * tables the api may read), the acknowledgements of api.alert_acknowledgements (migration 0024),
 * which the api alone reads and writes, and the settings of api.alert_settings (migration 0030).
 */

interface MessageRow {
  id: string;
  state: MessageState;
  since: Date;
  partner: string | null;
  file_name: string | null;
  error: unknown;
}

function errorOf(value: unknown): { code: string; message: string } | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { code, message } = value as { code?: unknown; message?: unknown };
  return typeof code === "string" && typeof message === "string" ? { code, message } : undefined;
}

export class PgAlertMessageSource implements AlertMessageSource {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async candidates(environment: Environment, query: AlertCandidates): Promise<AlertMessage[]> {
    // The same conditions as the worker's sweep: failed, in a step of processing since a while, or
    // delivered to a partner, whose acknowledgement was asked for and has not come since a while
    // (#499, #653), among the messages received lately. An interchange recorded before migration
    // 0038 does not say whether it asked: it is listed.
    const { rows } = await this.#pool.query<MessageRow>(
      `SELECT m.id, m.state, entered.since, p.name AS partner, m.file_name, m.error
          FROM api.messages m
          JOIN api.environments e ON e.id = m.environment_id
          CROSS JOIN LATERAL (
            SELECT coalesce((SELECT max(t.at) FROM api.transitions t WHERE t.message_id = m.id),
              m.received_at) AS since
          ) entered
          LEFT JOIN api.partners p ON p.id = m.partner_id
        WHERE e.key = $1
          AND m.received_at >= $2
          AND m.state IN ('received', 'parsed', 'validated', 'mapped', 'delivered', 'failed')
          AND ((m.state = 'failed' AND $3::boolean)
            OR (m.state IN ('received', 'parsed', 'validated', 'mapped')
                AND $4::timestamptz IS NOT NULL AND entered.since <= $4)
            OR (m.state = 'delivered' AND m.direction = 'outbound'
                AND $5::timestamptz IS NOT NULL AND entered.since <= $5
                AND (SELECT i.acknowledgement_requested FROM api.interchanges i
                  WHERE i.message_id = m.id ORDER BY i.position DESC LIMIT 1) IS NOT FALSE))
        ORDER BY entered.since, m.id
        LIMIT ${MAX_CANDIDATES + 1}`,
      [environment, query.receivedAfter, query.failed, query.stuckSince, query.unacknowledgedSince],
    );
    return rows.map((row) => alertMessage(row, environment));
  }

  async undelivered(environment: Environment, failedAfter: Date): Promise<AlertMessage[]> {
    const { rows } = await this.#pool.query<MessageRow>(
      `SELECT m.id, m.state, a.failed_at AS since, p.name AS partner, m.file_name, a.error
          FROM (
            SELECT DISTINCT ON (x.message_id) x.message_id, x.failed_at, x.error
            FROM api.acknowledgements x
            WHERE x.failed_at IS NOT NULL AND x.failed_at >= $2
            ORDER BY x.message_id, x.failed_at, x.id
          ) a
          JOIN api.messages m ON m.id = a.message_id
          JOIN api.environments e ON e.id = m.environment_id
          LEFT JOIN api.partners p ON p.id = m.partner_id
        WHERE e.key = $1
        ORDER BY a.failed_at, m.id
        LIMIT ${MAX_CANDIDATES + 1}`,
      [environment, failedAfter],
    );
    return rows.map((row) => alertMessage(row, environment));
  }
}

function alertMessage(row: MessageRow, environment: Environment): AlertMessage {
  const error = errorOf(row.error);
  return {
    fileName: row.file_name,
    snapshot: {
      id: row.id,
      environment,
      state: row.state,
      since: new Date(row.since),
      ...(row.partner === null ? {} : { partner: row.partner }),
      ...(error === undefined ? {} : { error }),
    },
  };
}

interface AcknowledgementRow {
  incident: string;
  acknowledged_at: Date;
  token_id: string;
  note: string | null;
}

const acknowledgement = (row: AcknowledgementRow): Acknowledgement => ({
  at: new Date(row.acknowledged_at),
  tokenId: row.token_id,
  note: row.note,
});

export class PgAcknowledgementStore implements AcknowledgementStore {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async find(environment: Environment, incidents: readonly string[]) {
    const found = new Map<string, Acknowledgement>();
    if (incidents.length === 0) return found;
    const { rows } = await this.#pool.query<AcknowledgementRow>(
      `SELECT a.incident, a.acknowledged_at, a.token_id, a.note
          FROM api.alert_acknowledgements a
          JOIN api.environments e ON e.id = a.environment_id
        WHERE e.key = $1 AND a.incident = ANY($2::text[])`,
      [environment, incidents],
    );
    for (const row of rows) found.set(row.incident, acknowledgement(row));
    return found;
  }

  async record(environment: Environment, incident: string, value: Acknowledgement) {
    // The first acknowledgement stays: a second one at the same moment inserts nothing.
    const inserted = await this.#pool.query<AcknowledgementRow>(
      `INSERT INTO api.alert_acknowledgements (environment_id, incident, acknowledged_at, token_id, note)
          SELECT e.id, $2, $3, $4, $5 FROM api.environments e WHERE e.key = $1
        ON CONFLICT (environment_id, incident) DO NOTHING
        RETURNING incident, acknowledged_at, token_id, note`,
      [environment, incident, value.at, value.tokenId, value.note],
    );
    const row = inserted.rows[0];
    if (row !== undefined) return { acknowledgement: acknowledgement(row), created: true };
    const first = (await this.find(environment, [incident])).get(incident);
    if (first === undefined)
      throw new Error(`the environment ${environment} is not in the database`);
    return { acknowledgement: first, created: false };
  }
}

/**
 * The alert settings of api.alert_settings (migration 0030): one row per environment, which the
 * worker's sweeps read through api.worker_alert_settings. A row holds an environment's settings
 * as the service checked them, without the environment (the row's) and without any secret.
 */
export class PgAlertSettingsRepository implements AlertSettingsRepository {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async get(environment: Environment): Promise<SavedAlertSettings | undefined> {
    const { rows } = await this.#pool.query<{ settings: unknown; saved_at: Date }>(
      `SELECT s.settings, s.saved_at
          FROM api.alert_settings s
          JOIN api.environments e ON e.id = s.environment_id
        WHERE e.key = $1`,
      [environment],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    // A row edited by hand may hold anything. One the worker would not use (it logs it and alerts
    // from its file) is answered without settings, so that the console shows the defaults and an
    // administrator can save over it, instead of a 500.
    const unusable = { settings: undefined, savedAt: row.saved_at };
    const parsed = StoredSettingsSchema.safeParse(row.settings);
    if (!parsed.success) return unusable;
    const { channels, ...rest } = parsed.data;
    const settings: AlertSettings = {
      ...rest,
      environment,
      channels: channels.map((channel) =>
        channel.type === "email"
          ? { type: "email", to: [...channel.to], endpoint: channel.endpoint }
          : { type: "webhook", url: channel.url, secret: "", endpoint: channel.endpoint },
      ),
    };
    const problems = checkSettings({
      ...settings,
      channels: settings.channels.map((channel) =>
        channel.type === "webhook" ? { ...channel, secret: SIGNED_BY_THE_ENDPOINT } : channel,
      ),
    });
    return problems.length > 0 ? unusable : { settings, savedAt: row.saved_at };
  }

  async save(settings: AlertSettings, expectedSavedAt?: Date | null): Promise<Date | undefined> {
    const { environment, channels, ...rest } = settings;
    const stored: StoredSettings = {
      ...rest,
      channels: channels.map((channel) =>
        channel.type === "email"
          ? { type: "email", to: [...channel.to], endpoint: channel.endpoint ?? "" }
          : { type: "webhook", url: channel.url, endpoint: channel.endpoint ?? "" },
      ),
    };
    const { rows } = await this.#pool.query<{ saved_at: Date }>(
      // $3: whether the caller says what it read, $4: the time it read (null: nothing saved), in
      // milliseconds, as it was answered.
      `INSERT INTO api.alert_settings (environment_id, settings)
          SELECT e.id, $2::jsonb FROM api.environments e
            WHERE e.key = $1 AND (NOT $3 OR $4::timestamptz IS NULL
              OR EXISTS (SELECT FROM api.alert_settings s WHERE s.environment_id = e.id))
        ON CONFLICT (environment_id) DO UPDATE SET settings = EXCLUDED.settings, saved_at = now()
          WHERE NOT $3 OR date_trunc('milliseconds', api.alert_settings.saved_at) = $4::timestamptz
        RETURNING saved_at`,
      [environment, JSON.stringify(stored), expectedSavedAt !== undefined, expectedSavedAt ?? null],
    );
    const row = rows[0];
    if (row !== undefined) return row.saved_at;
    if (expectedSavedAt !== undefined) return undefined;
    throw new Error(`no environment ${environment}`);
  }
}

/** The test alerts asked, in api.alert_tests (migration 0030), which the worker's sweeps take. */
export class PgAlertOutbox implements AlertOutbox {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = sharedPool(pool);
  }

  async request(alert: TestAlert): Promise<boolean> {
    // One request at most waits per environment (the unique index of migration 0030). One that
    // waited 10 minutes is one no sweep takes (the file is used, or no channel is saved): the new
    // request replaces it, so a test can always be asked again.
    const { rowCount } = await this.#pool.query(
      `INSERT INTO api.alert_tests (id, environment_id)
          SELECT $1, id FROM api.environments WHERE key = $2
        ON CONFLICT (environment_id) WHERE taken_at IS NULL
          DO UPDATE SET id = EXCLUDED.id, requested_at = now()
          WHERE api.alert_tests.requested_at < now() - interval '10 minutes'`,
      [alert.id, alert.environment],
    );
    return rowCount === 1;
  }
}

/** What a stored row must hold to be read back: an entry of the worker's alerts file. */
const StoredSettingsSchema = z.strictObject({
  failed: z.boolean(),
  stuckAfterMinutes: z.int().nullable(),
  acknowledgementWithinMinutes: z.int().nullable(),
  consoleUrl: z.string(),
  channels: z
    .array(
      z.discriminatedUnion("type", [
        z.strictObject({ type: z.literal("email"), to: z.array(z.string()), endpoint: z.string() }),
        z.strictObject({ type: z.literal("webhook"), url: z.string(), endpoint: z.string() }),
      ]),
    )
    .max(10),
});

/** A row's settings: an environment's entry of the worker's alerts file. */
interface StoredSettings {
  readonly failed: boolean;
  readonly stuckAfterMinutes: number | null;
  readonly acknowledgementWithinMinutes: number | null;
  readonly consoleUrl: string;
  readonly channels: readonly (
    | { readonly type: "email"; readonly to: readonly string[]; readonly endpoint: string }
    | { readonly type: "webhook"; readonly url: string; readonly endpoint: string }
  )[];
}
