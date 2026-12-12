import type { AlertSettings, Environment, MessageState } from "@libredi/alerts";
import type pg from "pg";
import type {
  Acknowledgement,
  AcknowledgementStore,
  AlertCandidates,
  AlertMessage,
  AlertMessageSource,
} from "../alerts/incidents.ts";
import { MAX_CANDIDATES } from "../alerts/incidents.ts";
import type {
  AlertOutbox,
  AlertSettingsRepository,
  SavedAlertSettings,
  TestAlert,
} from "../alerts/service.ts";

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
    this.#pool = pool;
  }

  async candidates(environment: Environment, query: AlertCandidates): Promise<AlertMessage[]> {
    // The same conditions as the worker's sweep: failed, in a step of processing since a while, or
    // delivered and not acknowledged since a while, among the messages received lately.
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
            OR (m.state = 'delivered'
                AND $5::timestamptz IS NOT NULL AND entered.since <= $5))
        ORDER BY entered.since, m.id
        LIMIT ${MAX_CANDIDATES + 1}`,
      [environment, query.receivedAfter, query.failed, query.stuckSince, query.unacknowledgedSince],
    );
    return rows.map((row) => {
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
    });
  }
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
    this.#pool = pool;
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
    this.#pool = pool;
  }

  async get(environment: Environment): Promise<SavedAlertSettings | undefined> {
    const { rows } = await this.#pool.query<{ settings: StoredSettings; saved_at: Date }>(
      `SELECT s.settings, s.saved_at
          FROM api.alert_settings s
          JOIN api.environments e ON e.id = s.environment_id
        WHERE e.key = $1`,
      [environment],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    const { channels, ...rest } = row.settings;
    return {
      settings: {
        ...rest,
        environment,
        // A row edited by hand may hold anything; the worker then logs it and uses its file.
        channels: (Array.isArray(channels) ? channels : []).map((channel) =>
          channel.type === "email" ? channel : { ...channel, secret: "" },
        ),
      },
      savedAt: row.saved_at,
    };
  }

  async save(settings: AlertSettings): Promise<Date> {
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
      `INSERT INTO api.alert_settings (environment_id, settings)
          SELECT id, $2::jsonb FROM api.environments WHERE key = $1
        ON CONFLICT (environment_id) DO UPDATE SET settings = EXCLUDED.settings, saved_at = now()
        RETURNING saved_at`,
      [environment, JSON.stringify(stored)],
    );
    const row = rows[0];
    if (row === undefined) throw new Error(`no environment ${environment}`);
    return row.saved_at;
  }
}

/** The test alerts asked, in api.alert_tests (migration 0030), which the worker's sweeps take. */
export class PgAlertOutbox implements AlertOutbox {
  readonly #pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.#pool = pool;
  }

  async request(alert: TestAlert): Promise<boolean> {
    // One request at most waits per environment (the unique index of migration 0030).
    const { rowCount } = await this.#pool.query(
      `INSERT INTO api.alert_tests (id, environment_id)
          SELECT $1, id FROM api.environments WHERE key = $2
        ON CONFLICT (environment_id) WHERE taken_at IS NULL DO NOTHING`,
      [alert.id, alert.environment],
    );
    return rowCount === 1;
  }
}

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
