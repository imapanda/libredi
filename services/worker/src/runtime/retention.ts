import { readFile } from "node:fs/promises";
import {
  applyRetention,
  DEFAULT_RETENTION,
  loadRetentionPolicy,
  planRetention,
  type RemovableArchive,
  type RetentionPolicy,
  type RetentionResult,
} from "@libredi/archive";
import { type Job, type SqlClient, sendJob } from "@libredi/queue";
import { RETENTION_QUEUE, retentionJobs } from "../pipeline/jobs.ts";

/*
 * Retention (#456): the policy of contracts/retention, applied by the worker to each environment
 * every hour (`retention.sweep`, a job of worker.schedules on the queue worker_retention,
 * migration 0021). A message past its retention and done with goes from the database with what
 * hangs on it, and its files go from the archive once no message refers to them. It is a dry run
 * until LIBREDI_RETENTION_APPLY=on: the sweep then only reports what is past its retention.
 */

export type Log = (entry: Record<string, unknown>) => void;

/**
 * The message types that each canonical document type of a policy stands for: a policy is written
 * by document (`invoice`), the database knows the type of a flow or of a document (`INVOIC`).
 */
export const MESSAGE_TYPES: Readonly<Record<string, readonly string[]>> = {
  order: ["ORDERS", "850"],
  orderResponse: ["ORDRSP", "855"],
  despatchAdvice: ["DESADV", "856"],
  invoice: ["INVOIC", "810"],
  receivingAdvice: ["RECADV", "861"],
  orderChange: ["ORDCHG", "860"],
  priceCatalogue: ["PRICAT", "832"],
  inventoryReport: ["INVRPT", "846"],
  salesReport: ["SLSRPT", "852"],
  remittanceAdvice: ["REMADV", "820"],
  partyInformation: ["PARTIN", "816"],
};

/**
 * Messages a job removes at most, and files: a job is one transaction, kept short. While more is
 * due, the job sends a follow-up, up to FOLLOW_UPS an hour per environment.
 */
export const SWEEP_MESSAGES = 1_000;
export const SWEEP_FILES = 1_000;
export const FOLLOW_UPS = 100;
/** A dry run, every hour, counts the messages past their retention up to this. */
export const REPORT_CAP = 10_000;
const counted = (messages: number) => (messages >= REPORT_CAP ? `${REPORT_CAP} or more` : messages);
/**
 * How long a file waits between leaving the database and leaving the archive
 * (api.worker_archive_removals_due): a service that stores the same bytes meanwhile writes its row
 * within it, and the file is then kept.
 */
export const REMOVAL_DELAY_MS = 3_600_000;

/** The policy of one environment, as migration 0021's functions take it. */
export interface RetentionParameters {
  /** The ISO 8601 duration of what the policy does not name, or null: kept. */
  readonly default: string | null;
  /** Message types (`INVOIC`), each with its duration in `retentions`. */
  readonly types: readonly string[];
  readonly retentions: readonly string[];
}

/** The parameters of `environment`, or undefined when the policy has nothing for it. */
export function retentionParameters(
  policy: RetentionPolicy,
  environment: string,
): RetentionParameters | undefined {
  if (!Object.hasOwn(policy.environments, environment)) return undefined;
  const settings = policy.environments[environment] ?? {};
  const types: string[] = [];
  const retentions: string[] = [];
  for (const [document, duration] of Object.entries(settings.documents ?? {})) {
    for (const type of Object.hasOwn(MESSAGE_TYPES, document)
      ? (MESSAGE_TYPES[document] ?? [])
      : []) {
      types.push(type);
      retentions.push(duration);
    }
  }
  return { default: settings.default ?? null, types, retentions };
}

/** What a person should know of a policy: what it names that no message type stands for, and
 * retentions shorter than Libredi's defaults. */
export function retentionWarnings(policy: RetentionPolicy): string[] {
  const warnings = planRetention(policy, [], new Date(0)).warnings;
  for (const [environment, settings] of Object.entries(policy.environments)) {
    for (const document of Object.keys(settings.documents ?? {})) {
      if (!Object.hasOwn(MESSAGE_TYPES, document)) {
        warnings.push(
          `In ${environment}, documents.${document} names no message type Libredi knows (${Object.keys(MESSAGE_TYPES).join(", ")}): its messages take the default.`,
        );
      }
    }
  }
  return warnings;
}

/**
 * The policy of the configuration folder (contracts/retention), with Libredi's defaults for what it
 * does not say; undefined when there is no file (the defaults then apply). A file that is not JSON
 * or not a valid policy throws: the worker does not start on it.
 */
export async function loadRetentionFile(path: string): Promise<RetentionPolicy | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  return loadRetentionPolicy(document);
}

export interface RetentionSweepOptions {
  /** The policy: the file's, or DEFAULT_RETENTION. */
  readonly policy?: RetentionPolicy;
  /** Remove what is past its retention (LIBREDI_RETENTION_APPLY=on); otherwise only report it. */
  readonly apply: boolean;
  /** The archive the files go from. */
  readonly archive: RemovableArchive;
  readonly log: Log;
  /** Messages and files a job removes at most (SWEEP_MESSAGES, SWEEP_FILES). */
  readonly perJob?: number;
}

/** The files of one batch: checked by the database, then removed at once. */
const FILES_PER_BATCH = 100;

/**
 * The handler of `retention.sweep` for the job's environment, in the job's transaction. One sweep
 * per environment at a time (an advisory lock of the transaction): a sweep that finds another still
 * running leaves it the work. The clock is the database's. While more is due than a job removes,
 * it sends a follow-up in its transaction, up to FOLLOW_UPS after the scheduled one.
 *
 * - Dry run: logs how many messages are past their retention, and the oldest; removes nothing.
 * - Applied: first removes from the archive the files that left the database at least an hour
 *   ago, by batches of FILES_PER_BATCH, each checked by the database just before (a file that
 *   something refers to again stays); then removes up to SWEEP_MESSAGES messages past their
 *   retention, which writes one entry in the audit log, and plans the removal of the files that
 *   nothing refers to any more.
 */
export function createRetentionSweep(options: RetentionSweepOptions) {
  const policy = options.policy ?? DEFAULT_RETENTION;
  return async (job: Job, client: SqlClient): Promise<void> => {
    const environment = job.environment;
    const parameters = retentionParameters(policy, environment);
    if (parameters === undefined) {
      options.log({
        level: "debug",
        msg: "no retention policy for this environment: everything is kept",
        environment,
      });
      return;
    }
    const { rows: lock } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      [`libredi.retention.sweep.${environment}`],
    );
    if (lock[0]?.locked !== true) return;
    // The floor that the database owner sets (api.retention_floors): a policy under it is refused,
    // said at each sweep, and no message is removed. The files already out of the database, planned
    // for removal, still go: no floor applies to them.
    const { rows: floors } = await client.query<{ floor: string; allowed: boolean }>(
      "SELECT floor, allowed FROM api.worker_retention_floor_check($1, $2, $3, $4)",
      [environment, parameters.default, parameters.types, parameters.retentions],
    );
    const floor = floors[0];
    // No row: the database has no such environment. The schedules sweep each environment the
    // worker knows, and an installation may have only one of them: nothing to do, nothing to say.
    if (floor === undefined) return;
    if (!floor.allowed) {
      options.log({
        level: "error",
        msg: "the retention policy is shorter than the floor of its environment, which the database owner sets (api.retention_floors): no message is removed",
        environment,
        floor: floor.floor,
      });
    }
    const policyArguments = [
      environment,
      parameters.default,
      parameters.types,
      parameters.retentions,
    ];

    if (!options.apply) {
      if (!floor.allowed) return;
      const { rows } = await client.query<{
        expired: string;
        on_hold: string;
        oldest: Date | null;
      }>("SELECT * FROM api.worker_retention_report($1, $2, $3, $4, $5)", [
        ...policyArguments,
        REPORT_CAP,
      ]);
      const report = rows[0];
      const expired = Number(report?.expired ?? 0);
      const onHold = Number(report?.on_hold ?? 0);
      if (expired > 0 || onHold > 0) {
        options.log({
          level: "info",
          msg: "retention is a dry run: messages past their retention are kept until LIBREDI_RETENTION_APPLY=on",
          environment,
          pastRetention: counted(expired),
          oldest: report?.oldest?.toISOString(),
          onLegalHold: counted(onHold),
        });
      }
      return;
    }

    const files: RetentionResult = { dryRun: false, removed: 0, missing: 0, failed: [] };
    const perJob = options.perJob ?? SWEEP_MESSAGES;
    let after = "";
    let read = 0;
    while (read < Math.min(perJob, SWEEP_FILES)) {
      const { rows: batch } = await client.query<{ file: string; keep: boolean }>(
        "SELECT file, keep FROM api.worker_archive_removals_due($1, $2, $3)",
        [environment, after, Math.min(FILES_PER_BATCH, perJob - read)],
      );
      if (batch.length === 0) break;
      read += batch.length;
      after = batch[batch.length - 1]?.file ?? after;
      const removable = batch.filter((row) => !row.keep).map((row) => row.file);
      const result = await applyRetention(
        {
          now: new Date().toISOString(),
          removals: removable.map((sha256) => ({ sha256, records: 0, expiredAt: "" })),
          kept: 0,
          environments: {},
          warnings: [],
        },
        options.archive,
        { dryRun: false },
      );
      files.removed += result.removed;
      files.missing += result.missing;
      files.failed.push(...result.failed);
      const failed = new Set(result.failed.map((failure) => failure.sha256));
      const done = removable.filter((file) => !failed.has(file));
      if (done.length > 0) {
        await client.query("DELETE FROM worker.archive_removals WHERE sha256 = ANY($1)", [done]);
      }
      // A file that could not go is tried again an hour later, behind the others.
      if (failed.size > 0) {
        await client.query(
          "UPDATE worker.archive_removals SET planned_at = now() WHERE sha256 = ANY($1)",
          [[...failed]],
        );
      }
    }

    // The scheduled sweep starts from the oldest message, and each of its follow-ups where the job
    // before stopped, which the database remembers: the messages that stay (a longer retention, a
    // hold, a state that waits) are read once a sweep, not once a job.
    const continuation = Number(job.payload["continuation"] ?? 0);
    const applied = { messages: 0, files: 0, kept: 0, more: false };
    if (floor.allowed) {
      const { rows } = await client.query<typeof applied>(
        "SELECT * FROM api.worker_retention_sweep($1, $2, $3, $4, $5, $6)",
        [...policyArguments, Math.min(perJob, SWEEP_MESSAGES), continuation > 0],
      );
      Object.assign(applied, rows[0] ?? {});
    }
    // More may be due when a part was full: the next job takes it, in a transaction of its own.
    const more = applied.more || read >= Math.min(perJob, SWEEP_FILES);
    if (more && continuation < FOLLOW_UPS) {
      await sendJob(client, retentionJobs, RETENTION_QUEUE, {
        type: "retention.sweep",
        version: 1,
        environment,
        enqueuedAt: new Date().toISOString(),
        payload: { continuation: continuation + 1 },
      });
    }
    if (applied.messages > 0 || files.removed > 0 || files.missing > 0 || files.failed.length > 0) {
      options.log({
        level: files.failed.length > 0 ? "warn" : "info",
        msg: "retention applied",
        environment,
        messagesRemoved: applied.messages,
        filesPlanned: applied.files,
        keptForDuplicates: applied.kept,
        filesRemoved: files.removed,
        filesAlreadyGone: files.missing,
        // The address of a file says nothing of its content; the error says why it stayed.
        filesFailed: files.failed.map((failure) => ({
          sha256: failure.sha256,
          error: failure.error.slice(0, 200),
        })),
        ...(more ? { more: true, continuation } : {}),
      });
    }
  };
}
