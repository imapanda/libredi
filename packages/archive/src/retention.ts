import { checkAddress, type RemovableArchive, type Sha256 } from "./archive.ts";

/** An ISO 8601 duration in whole years, months or days: `P10Y`, `P18M`, `P90D`. */
export type Duration = string;

/** contracts/retention/retention.schema.json. */
export interface RetentionPolicy {
  schemaVersion: 1;
  environments: Record<string, EnvironmentPolicy>;
}

export interface EnvironmentPolicy {
  default?: Duration;
  documents?: Record<string, Duration>;
}

/**
 * Libredi's defaults, used for what a policy does not say. Production: 10 years for invoices,
 * the period for which French law asks a company to keep its accounting records and their
 * supporting documents (Code de commerce, article L123-22), and 6 years for other documents, the
 * period during which the tax administration may ask for them (Livre des procédures fiscales,
 * article L102 B). Test: 90 days. Check them with whoever is in charge of your legal obligations.
 */
export const DEFAULT_RETENTION: RetentionPolicy = {
  schemaVersion: 1,
  environments: {
    production: { default: "P6Y", documents: { invoice: "P10Y" } },
    test: { default: "P90D" },
  },
};

/** A message that refers to an archived file: what the database will give the retention job. */
export interface ArchivedRecord {
  sha256: Sha256;
  environment: string;
  /** The canonical document type, such as `invoice`; absent for a file of no document. */
  documentType?: string | null;
  /** When the file was archived, as an ISO 8601 date and time with an offset. */
  archivedAt: string;
  /** A record on legal hold keeps its file whatever the policy says. */
  legalHold?: boolean;
}

/** A file that no record needs any more. */
export interface Removal {
  sha256: Sha256;
  /** The records that referred to it. */
  records: number;
  /** When the last of them expired. */
  expiredAt: string;
}

export interface RetentionPlan {
  /** The moment the plan was made for. */
  now: string;
  /** The files to remove, oldest expiry first. */
  removals: Removal[];
  /** Files kept: a record is not past its retention, is on hold or has no policy. */
  kept: number;
  /** For each environment: records read, records past their retention, records on hold. */
  environments: Record<string, { records: number; expired: number; onHold: number }>;
  /** Things a person should look at: an unknown environment, a retention below the defaults. */
  warnings: string[];
}

/** A policy that is not valid, with every problem found. */
export class RetentionPolicyError extends Error {
  override readonly name = "RetentionPolicyError";
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`The retention policy is not valid: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

const DURATION = /^P([1-9][0-9]{0,2})(Y|M|D)$/;
/** A date, or a date and time with an offset: never a time that depends on the machine's zone. */
const MOMENT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,62}$/;
const DOCUMENT_TYPE = /^[a-zA-Z][a-zA-Z0-9]{0,62}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Checks a policy (parsed from JSON or YAML) as its schema does, and returns it with the defaults
 * of Libredi filled in for what it does not say. Throws RetentionPolicyError.
 */
export function loadRetentionPolicy(document: unknown): RetentionPolicy {
  const problems: string[] = [];
  if (!isObject(document)) throw new RetentionPolicyError(["the policy must be an object"]);
  for (const key of Object.keys(document)) {
    if (key !== "schemaVersion" && key !== "environments") problems.push(`unknown property ${key}`);
  }
  if (document["schemaVersion"] !== 1) problems.push("schemaVersion must be 1");
  const environments = document["environments"];
  if (!isObject(environments)) problems.push("environments must be an object");
  const result: RetentionPolicy = {
    schemaVersion: 1,
    environments: structuredClone(DEFAULT_RETENTION.environments),
  };
  for (const [name, value] of Object.entries(isObject(environments) ? environments : {})) {
    const at = `environments.${name}`;
    if (!ENVIRONMENT.test(name)) problems.push(`${at}: not a valid environment name`);
    if (!isObject(value)) {
      problems.push(`${at} must be an object`);
      continue;
    }
    const merged: EnvironmentPolicy = {
      ...(Object.hasOwn(result.environments, name) ? result.environments[name] : {}),
    };
    for (const [key, item] of Object.entries(value)) {
      if (key === "default") {
        if (typeof item !== "string" || !DURATION.test(item)) {
          problems.push(`${at}.default must be a duration such as P10Y, P18M or P90D`);
        } else merged.default = item;
      } else if (key === "documents") {
        if (!isObject(item)) {
          problems.push(`${at}.documents must be an object`);
          continue;
        }
        const documents = { ...merged.documents };
        for (const [type, duration] of Object.entries(item)) {
          if (!DOCUMENT_TYPE.test(type))
            problems.push(`${at}.documents: ${type} is not a document type`);
          else if (typeof duration !== "string" || !DURATION.test(duration)) {
            problems.push(`${at}.documents.${type} must be a duration such as P10Y, P18M or P90D`);
          } else {
            Object.defineProperty(documents, type, {
              value: duration,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        merged.documents = documents;
      } else {
        problems.push(`${at}: unknown property ${key}`);
      }
    }
    Object.defineProperty(result.environments, name, {
      value: merged,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (problems.length > 0) throw new RetentionPolicyError(problems);
  return result;
}

/** `start` plus `duration`, on the calendar in UTC. February 29 plus a year is March 1. */
export function addDuration(start: Date, duration: Duration): Date {
  const match = DURATION.exec(duration);
  if (!match) throw new RangeError(`${duration} is not a duration such as P10Y, P18M or P90D`);
  const amount = Number(match[1]);
  const end = new Date(start.getTime());
  if (match[2] === "Y") end.setUTCFullYear(end.getUTCFullYear() + amount);
  else if (match[2] === "M") end.setUTCMonth(end.getUTCMonth() + amount);
  else end.setUTCDate(end.getUTCDate() + amount);
  return end;
}

/** The retention of a record, or undefined when the policy has none for its environment. */
function retentionOf(policy: RetentionPolicy, record: ArchivedRecord): Duration | undefined {
  const environment = Object.hasOwn(policy.environments, record.environment)
    ? policy.environments[record.environment]
    : undefined;
  if (!environment) return undefined;
  const type = record.documentType ?? undefined;
  const documents = environment.documents ?? {};
  if (type !== undefined && Object.hasOwn(documents, type)) return documents[type];
  return environment.default;
}

const months = (duration: Duration): number => {
  const [, amount, unit] = DURATION.exec(duration) ?? [];
  const n = Number(amount);
  return unit === "Y" ? n * 12 : unit === "M" ? n : n / 30.4375;
};

/**
 * What a retention job would remove at `now`, without touching anything: a file goes when every
 * record that refers to it is past its retention and none is on hold. A record of an environment
 * the policy does not know keeps its file, and is reported.
 */
export function planRetention(
  policy: RetentionPolicy,
  records: Iterable<ArchivedRecord>,
  now: Date,
): RetentionPlan {
  if (Number.isNaN(now.getTime())) throw new RangeError("now is not a date");
  const warnings: string[] = [];
  const environments: RetentionPlan["environments"] = {};
  /** By file: undefined once a record needs it; otherwise the latest expiry and the count. */
  const files = new Map<Sha256, { expiredAt: number; records: number } | null>();
  const unknown = new Set<string>();
  /** Environments that have a policy, but no retention for some document types. */
  const uncovered = new Set<string>();

  for (const record of records) {
    checkAddress(record.sha256);
    let counts = Object.hasOwn(environments, record.environment)
      ? environments[record.environment]
      : undefined;
    if (!counts) {
      counts = { records: 0, expired: 0, onHold: 0 };
      Object.defineProperty(environments, record.environment, {
        value: counts,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    counts.records++;
    const archivedAt = new Date(record.archivedAt);
    if (
      typeof record.archivedAt !== "string" ||
      !MOMENT.test(record.archivedAt) ||
      Number.isNaN(archivedAt.getTime())
    ) {
      throw new RangeError(
        `record of ${record.sha256}: archivedAt ${JSON.stringify(record.archivedAt)} is not a date, or a date and time with an offset`,
      );
    }
    const retention = retentionOf(policy, record);
    if (retention === undefined) {
      if (Object.hasOwn(policy.environments, record.environment)) {
        uncovered.add(
          `${record.environment}\u0000${record.documentType ?? "files of no document"}`,
        );
      } else {
        unknown.add(record.environment);
      }
    }
    const expiry =
      retention === undefined ? undefined : addDuration(archivedAt, retention).getTime();
    const expired = expiry !== undefined && expiry <= now.getTime();
    if (expired) counts.expired++;
    if (record.legalHold) counts.onHold++;

    const previous = files.get(record.sha256);
    if (!expired || record.legalHold || previous === null) {
      files.set(record.sha256, null);
    } else {
      files.set(record.sha256, {
        expiredAt: Math.max(previous?.expiredAt ?? 0, expiry as number),
        records: (previous?.records ?? 0) + 1,
      });
    }
  }

  for (const name of [...unknown].sort()) {
    warnings.push(`Environment ${name} has no retention policy: its files are kept.`);
  }
  for (const key of [...uncovered].sort()) {
    const [name, type] = key.split("\u0000");
    warnings.push(
      `Environment ${name} has no retention for ${type === "files of no document" ? type : `${type} documents`} and no default: they are kept.`,
    );
  }
  for (const [name, environment] of Object.entries(policy.environments)) {
    const defaults = Object.hasOwn(DEFAULT_RETENTION.environments, name)
      ? DEFAULT_RETENTION.environments[name]
      : undefined;
    if (!defaults) continue;
    const pairs: [string, Duration | undefined, Duration | undefined][] = [
      ["other documents", environment.default, defaults.default],
      ...Object.entries(defaults.documents ?? {}).map(
        ([type, duration]): [string, Duration | undefined, Duration | undefined] => [
          `${type} documents`,
          environment.documents?.[type] ?? environment.default,
          duration,
        ],
      ),
    ];
    for (const [what, set, recommended] of pairs) {
      if (set !== undefined && recommended !== undefined && months(set) < months(recommended)) {
        warnings.push(
          `In ${name}, ${what} are kept ${set}, less than the default ${recommended}: check that the law allows it.`,
        );
      }
    }
  }

  const removals: Removal[] = [];
  let kept = 0;
  for (const [sha256, file] of files) {
    if (file === null || file === undefined) kept++;
    else
      removals.push({
        sha256,
        records: file.records,
        expiredAt: new Date(file.expiredAt).toISOString(),
      });
  }
  removals.sort(
    (a, b) => a.expiredAt.localeCompare(b.expiredAt) || a.sha256.localeCompare(b.sha256),
  );
  return { now: now.toISOString(), removals, kept, environments, warnings };
}

/** A plan as a report for a person, to read before anything is removed. */
export function formatRetentionPlan(plan: RetentionPlan, shown = 20): string {
  const lines = [`Retention plan at ${plan.now}`];
  for (const [name, counts] of Object.entries(plan.environments).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    lines.push(
      `  ${name}: ${counts.records} records, ${counts.expired} past their retention, ${counts.onHold} on legal hold`,
    );
  }
  lines.push(`Files to remove: ${plan.removals.length}. Files kept: ${plan.kept}.`);
  for (const removal of plan.removals.slice(0, shown)) {
    lines.push(`  ${removal.sha256}  expired ${removal.expiredAt}  (${removal.records} records)`);
  }
  if (plan.removals.length > shown) lines.push(`  ... and ${plan.removals.length - shown} more`);
  for (const warning of plan.warnings) lines.push(`Warning: ${warning}`);
  return lines.join("\n");
}

export interface RetentionResult {
  /** True when nothing was removed because it was a dry run. */
  dryRun: boolean;
  removed: number;
  /** Planned files that were already gone. */
  missing: number;
  /** Files that could not be removed, with why; the others were still removed. */
  failed: { sha256: Sha256; error: string }[];
}

/**
 * Files removed at the same time: each waits for its disk or its store, and a sweep that holds a
 * transaction should be short, without taking the store from the messages.
 */
const REMOVALS_AT_ONCE = 8;

/**
 * Carries out a plan. With `dryRun` (the default), removes nothing and only counts: run it, read
 * `formatRetentionPlan`, then run again with `dryRun: false`. A file that fails to go does not stop
 * the others, and a plan that was stopped half-way is carried out again from its start: what went
 * already counts as missing.
 */
export async function applyRetention(
  plan: RetentionPlan,
  archive: RemovableArchive,
  options: { dryRun?: boolean } = {},
): Promise<RetentionResult> {
  const dryRun = options.dryRun ?? true;
  const result: RetentionResult = { dryRun, removed: 0, missing: 0, failed: [] };
  if (dryRun) return result;
  const removals = plan.removals.values();
  const removing = Array.from({ length: REMOVALS_AT_ONCE }, async () => {
    for (const { sha256 } of removals) {
      try {
        if (await archive.remove(sha256)) result.removed++;
        else result.missing++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result.failed.push({ sha256, error: message });
      }
    }
  });
  await Promise.all(removing);
  return result;
}
