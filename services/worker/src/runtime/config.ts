/*
 * The configuration of the worker, from the environment. Without LIBREDI_DATABASE_URL the worker
 * runs with stores in memory: nothing it records survives a restart, so it says so at start.
 */
export interface WorkerConfig {
  /** PostgreSQL, with the schema of packages/db and pgmq. */
  readonly databaseUrl: string | undefined;
  /** The translator service (#254), such as http://translator:8080. */
  readonly translatorUrl: string | undefined;
  /** The archive folder shared with the api and the connectors. */
  readonly archiveDir: string;
  /** The flows: one folder each, with its flow.yaml (examples/flows). */
  readonly flowsDir: string;
  /** Database flow ids to folders of flowsDir: `1=orders-to-csv,2=csv-to-desadv`. */
  readonly flowFolders: ReadonlyMap<string, string>;
  /** Registries of the EDIFACT directories (JSON files of contracts/registry). */
  readonly registriesDir: string | undefined;
  /** Jobs of a queue each consumer reads at once. */
  readonly batch: number;
  /**
   * Jobs of the pipeline handled at the same time: as many consumers of `messages`, each on its
   * own connection (ADR 12: four by default).
   */
  readonly concurrency: number;
  /**
   * Wake on pgmq's notifications when a job is sent (LIBREDI_WORKER_NOTIFY, on by default), with
   * polling as the fallback; off: polling only.
   */
  readonly notify: boolean;
  /**
   * The alert settings of each environment (#420): a JSON file of the configuration folder. Without
   * it, nobody is told of a failed, stuck or unacknowledged message, and the worker says so.
   */
  readonly alertsFile: string;
  /**
   * The retention policy (contracts/retention, #456): a JSON file of the configuration folder.
   * Without it, Libredi's defaults apply (production: 6 years, 10 for invoices; test: 90 days).
   */
  readonly retentionFile: string;
  /**
   * Remove what is past its retention (LIBREDI_RETENTION_APPLY=on); off by default, a dry run that
   * only reports it.
   */
  readonly retentionApply: boolean;
  /** How often each replica looks for due schedules (worker.schedules), in seconds. */
  readonly schedulerSeconds: number;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function folders(value: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const pair of (value ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [id, folder] = pair.split("=", 2).map((p) => p.trim());
    if (!id || !folder || !/^[a-z0-9][a-z0-9._-]*$/.test(folder)) {
      throw new ConfigError(`LIBREDI_FLOW_FOLDERS: "${pair}" is not id=folder`);
    }
    map.set(id, folder);
  }
  return map;
}

export function readConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  const url = (name: string) => {
    const value = env[name];
    if (value === undefined || value === "") return undefined;
    try {
      new URL(value);
    } catch {
      throw new ConfigError(`${name} is not a URL`);
    }
    return value;
  };
  const batch = Number(env["LIBREDI_WORKER_BATCH"] ?? "1");
  if (!Number.isInteger(batch) || batch < 1 || batch > 100) {
    throw new ConfigError("LIBREDI_WORKER_BATCH is a whole number from 1 to 100");
  }
  const concurrency = Number(env["LIBREDI_WORKER_CONCURRENCY"] ?? "4");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new ConfigError("LIBREDI_WORKER_CONCURRENCY is a whole number from 1 to 32");
  }
  const notifySetting = env["LIBREDI_WORKER_NOTIFY"] ?? "on";
  if (notifySetting !== "on" && notifySetting !== "off") {
    throw new ConfigError("LIBREDI_WORKER_NOTIFY is on or off");
  }
  const notify = notifySetting === "on";
  const retentionApply = env["LIBREDI_RETENTION_APPLY"] || "off";
  if (retentionApply !== "on" && retentionApply !== "off") {
    throw new ConfigError("LIBREDI_RETENTION_APPLY is on or off");
  }
  const schedulerSeconds = Number(env["LIBREDI_WORKER_SCHEDULER_SECONDS"] ?? "30");
  if (!Number.isInteger(schedulerSeconds) || schedulerSeconds < 1 || schedulerSeconds > 3600) {
    throw new ConfigError("LIBREDI_WORKER_SCHEDULER_SECONDS is a whole number from 1 to 3600");
  }
  return {
    databaseUrl: url("LIBREDI_DATABASE_URL"),
    translatorUrl: url("LIBREDI_TRANSLATOR_URL"),
    archiveDir: env["LIBREDI_ARCHIVE_DIR"] || "/var/lib/libredi/archive",
    flowsDir: env["LIBREDI_FLOWS_DIR"] || "/etc/libredi/flows",
    flowFolders: folders(env["LIBREDI_FLOW_FOLDERS"]),
    registriesDir: env["LIBREDI_REGISTRIES_DIR"] || undefined,
    batch,
    concurrency,
    notify,
    alertsFile: env["LIBREDI_ALERTS_FILE"] || "/etc/libredi/alerts/alerts.json",
    retentionFile: env["LIBREDI_RETENTION_FILE"] || "/etc/libredi/retention/retention.json",
    retentionApply: retentionApply === "on",
    schedulerSeconds,
  };
}
